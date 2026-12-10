//! Shared CUI/tray interpretation. Describes recording, never hardware health.
use serde_json::{json, Value};
use crate::machine_dir;

pub(crate) fn read_snapshot_file(path: &std::path::Path) -> Result<Vec<u8>, String> {
    use std::io::Read;
    #[cfg(windows)]
    use std::os::windows::fs::OpenOptionsExt;
    for attempt in 0..8 {
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        options.share_mode(7); // FILE_SHARE_READ | WRITE | DELETE across atomic Replace
        match options.open(path).and_then(|mut f| {
            let mut bytes = Vec::new();
            f.read_to_end(&mut bytes)?;
            Ok(bytes)
        }) {
            Ok(bytes) => return Ok(bytes),
            Err(e) if attempt < 7 && matches!(e.raw_os_error(), Some(5 | 32 | 33)) => {
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("Failed to read snapshot file".into())
}

fn parse_snapshot(path: &std::path::Path) -> Result<Value, String> {
    read_snapshot_file(path)
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).map_err(|e| e.to_string()))
}

fn read_json_snapshot(path: &std::path::Path) -> Result<Value, String> {
    let mut last_err = String::new();
    for attempt in 0..4 {
        match parse_snapshot(path) {
            Ok(v) => return Ok(v),
            Err(e) => {
                last_err = e;
                if attempt < 3 {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
            }
        }
    }
    Err(last_err)
}

pub fn read_coordinator() -> Value {
    let root=machine_dir();
    let runtime=read_json_snapshot(&root.join("runtime.json"))
        .or_else(|e| parse_snapshot(&root.join("runtime.previous.json")).map_err(|_| e))
        .unwrap_or_else(|e|json!({"error":e}));
    let age=runtime["time"].as_str().and_then(|t|chrono::DateTime::parse_from_rfc3339(t).ok())
        .map(|t|(chrono::Utc::now()-t.with_timezone(&chrono::Utc)).num_seconds());
    json!({"configured":root.join("sources.json").is_file(),"stopRequested":root.join("STOP-ALL").is_file(),"heartbeatAgeSeconds":age,"runtime":runtime})
}
pub fn summary(c:&Value) -> Value {
    let fresh=c["heartbeatAgeSeconds"].as_i64().is_some_and(|age|(0..=10).contains(&age));
    let workers=c["runtime"]["workers"].as_array();
    let running=workers.map(|a|a.iter().filter(|w|w["state"]=="recording"&&w["enabled"]!=false&&w["errorCount"].as_u64()==Some(0)).count()).unwrap_or(0);
    let enabled=workers.map(|a|a.iter().filter(|w|w["enabled"]!=false).count()).unwrap_or(0);
    let complete=["cpu","board","activity","evidence","extended"].iter().all(|name|workers.is_some_and(|a|a.iter().any(|w|w["name"]==*name && ((w["enabled"]==false&&w["state"]=="disabled")||(w["state"]=="recording"&&w["errorCount"].as_u64()==Some(0))))));
    let (state,label)=if c["configured"]!=true {("unconfigured","記録が未設定です")}
        else if c["stopRequested"]==true {if fresh {("stopping","記録を停止しています")}else{("stopped","記録は停止中です")}}
        else if !fresh {("unknown","記録の更新を確認できません")}
        else if complete && workers.is_some_and(|a|a.iter().all(|w|(w["enabled"]==false&&w["state"]=="disabled")||(w["state"]=="recording"&&w["errorCount"].as_u64()==Some(0)))) {("recording","記録中")}
        else {("attention","一部の記録を確認してください")};
    json!({"state":state,"label":label,"runningWorkers":running,"enabledWorkers":enabled,"heartbeatAgeSeconds":c["heartbeatAgeSeconds"],"time":c["runtime"]["time"]})
}

#[cfg(test)] mod tests {
    use super::*;
    fn healthy()->Value {
        let workers=["cpu","board","activity","evidence","extended"].iter().map(|n|json!({"name":n,"enabled":true,"state":"recording","errorCount":0})).collect::<Vec<_>>();
        json!({"configured":true,"heartbeatAgeSeconds":1,"runtime":{"workers":workers}})
    }
    #[test] fn stale_and_missing_do_not_show_green(){let mut c=healthy();assert_eq!(summary(&c)["state"],"recording");c["heartbeatAgeSeconds"]=json!(11);assert_eq!(summary(&c)["state"],"unknown");c["heartbeatAgeSeconds"]=json!(-2);assert_eq!(summary(&c)["state"],"unknown");assert_ne!(summary(&json!({}))["state"],"recording");}
    #[test] fn failure_and_opt_out_are_different(){let mut c=healthy();c["runtime"]["workers"][0]["errorCount"]=json!(1);assert_eq!(summary(&c)["state"],"attention");c["runtime"]["workers"][0]["enabled"]=json!(false);assert_eq!(summary(&c)["state"],"attention");c["runtime"]["workers"][0]["state"]=json!("disabled");assert_eq!(summary(&c)["state"],"recording");}
    #[test] fn explicit_stop_is_not_a_recording_failure(){let mut c=healthy();c["stopRequested"]=json!(true);assert_eq!(summary(&c)["state"],"stopping");c["heartbeatAgeSeconds"]=json!(30);assert_eq!(summary(&c)["state"],"stopped");}
    #[test] fn optional_maintenance_failure_requires_attention(){let mut c=healthy();c["runtime"]["workers"].as_array_mut().unwrap().push(json!({"name":"maintenance","enabled":true,"state":"recording-with-errors","errorCount":1}));assert_eq!(summary(&c)["state"],"attention");c["runtime"]["workers"][5]["state"]=json!("recording");c["runtime"]["workers"][5]["errorCount"]=json!(0);assert_eq!(summary(&c)["state"],"recording");}
    #[test] fn isolated_worker_cooldown_is_not_healthy(){let mut c=healthy();c["runtime"]["workers"].as_array_mut().unwrap().push(json!({"name":"module-performance","enabled":true,"state":"cooldown","errorCount":0}));assert_eq!(summary(&c)["state"],"attention");c["runtime"]["workers"][5]["enabled"]=json!(false);c["runtime"]["workers"][5]["state"]=json!("disabled");assert_eq!(summary(&c)["state"],"recording");}
}
