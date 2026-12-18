// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::Mutex;
use tauri::{Emitter, Manager};

mod database;
mod face_merge;
mod file_operations;
mod jxl_protocol;

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! Your name has length {}!", name, name.len())
}

struct OpenWithFiles(Mutex<Vec<String>>);

// Returns files delivered via macOS "Open With" before the frontend listener was ready,
// then clears the buffer so they aren't returned twice.
#[tauri::command]
fn get_open_with_files(state: tauri::State<OpenWithFiles>) -> Vec<String> {
    std::mem::take(&mut *state.0.lock().unwrap())
}

fn main() {
    tauri::Builder::default()
        .manage(OpenWithFiles(Mutex::new(vec![])))
        .manage(face_merge::FaceMergeState::default())
        .manage(file_operations::recycle::TrashedFiles::default())
        .plugin(tauri_plugin_cli::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_os::init())
        .register_asynchronous_uri_scheme_protocol("jxl", |_ctx, request, responder| {
            jxl_protocol::handle(request, responder)
        })
        .setup(|app| {
            app.manage(database::Database::init(app.handle())?);

            #[cfg(debug_assertions)]
            app.get_webview_window("main").unwrap().open_devtools();
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            greet,
            get_open_with_files,
            file_operations::save_files,
            file_operations::save_delete_files,
            file_operations::restore_trashed_files,
            file_operations::open_file_with,
            face_merge::detect_merge_faces,
            face_merge::merge_faces,
            face_merge::merge_faces_ora,
            database::settings::get_settings,
            database::settings::set_settings
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // macOS "Open With" fires RunEvent::Opened instead of passing CLI args.
            // We emit the event for the already-running case, and buffer in state
            // for the fresh-launch case (event may arrive before React mounts).
            match event {
                #[cfg(any(target_os = "macos", target_os = "ios"))]
                tauri::RunEvent::Opened { urls } => {
                    let paths: Vec<String> = urls
                        .iter()
                        .filter(|url| url.scheme() == "file")
                        .filter_map(|url| url.to_file_path().ok())
                        .filter_map(|p| p.to_str().map(String::from))
                        .collect();
                    if !paths.is_empty() {
                        app_handle.state::<OpenWithFiles>().0.lock().unwrap().extend(paths);
                    }
                }
                // Tauri ends the process without dropping managed state, so the
                // database has to be closed here to merge the WAL back into it.
                tauri::RunEvent::Exit => {
                    if let Some(database) = app_handle.try_state::<database::Database>() {
                        database.close();
                    }
                }
                _ => {}
            }
        });
}
