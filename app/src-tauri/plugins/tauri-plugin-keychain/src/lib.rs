#[cfg(not(target_os = "android"))]
use serde::Serialize;
#[cfg(not(target_os = "android"))]
use tauri::command;
use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(not(target_os = "android"))]
#[derive(Serialize)]
struct GetSecretResponse {
    value: Option<String>,
}

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "com.hoppe.cliprelay.keychain";

#[cfg(not(target_os = "android"))]
const SERVICE: &str = "com.hoppe.cliprelay";

// ─── 데스크탑 구현 (keyring 크레이트) ────────────────────────────

#[cfg(not(target_os = "android"))]
#[command]
fn set_secret(key: String, value: String) -> Result<(), String> {
    keyring::Entry::new(SERVICE, &key)
        .and_then(|entry| entry.set_secret(value.as_bytes()))
        .map_err(|e| format!("keychain set failed: {e}"))
}

#[cfg(not(target_os = "android"))]
#[command]
fn get_secret(key: String) -> Result<GetSecretResponse, String> {
    let entry = keyring::Entry::new(SERVICE, &key).map_err(|e| format!("keychain entry failed: {e}"))?;
    match entry.get_secret() {
        Ok(val) => {
            let s = String::from_utf8(val).map_err(|e| format!("keychain utf8 decode failed: {e}"))?;
            Ok(GetSecretResponse { value: Some(s) })
        }
        Err(keyring::Error::NoEntry) => Ok(GetSecretResponse { value: None }),
        Err(e) => Err(format!("keychain get failed: {e}")),
    }
}

#[cfg(not(target_os = "android"))]
#[command]
fn delete_secret(key: String) -> Result<(), String> {
    let entry = keyring::Entry::new(SERVICE, &key).map_err(|e| format!("keychain entry failed: {e}"))?;
    match entry.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("keychain delete failed: {e}")),
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    let builder = Builder::new("keychain");

    // Android에서는 등록하면 안 된다. Rust 핸들러가 받은 명령은 Kotlin(@Command)으로
    // 넘어가지 않아서, 빈 핸들러를 두면 저장이 성공한 척하고 아무것도 남지 않는다.
    #[cfg(not(target_os = "android"))]
    let builder =
        builder.invoke_handler(tauri::generate_handler![set_secret, get_secret, delete_secret]);

    builder
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _api.register_android_plugin(PLUGIN_IDENTIFIER, "KeychainPlugin")?;
            Ok(())
        })
        .build()
}
