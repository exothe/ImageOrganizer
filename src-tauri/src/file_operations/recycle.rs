// Moving files to the trash and back, for undoing a rejection.
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

/// macOS only: original path -> location in the trash. The trash crate cannot restore on macOS, so we remember where
/// Finder put each file. Windows and Linux look the file up in the trash instead.
#[derive(Default)]
pub struct TrashedFiles(Mutex<HashMap<String, PathBuf>>);

/// Trashes the files and returns the ones that could not be trashed.
pub fn trash(paths: Vec<String>, trashed: &TrashedFiles) -> Vec<String> {
    #[cfg(target_os = "macos")]
    {
        let locations = trash_with_finder(&paths);
        let mut map = trashed.0.lock().unwrap();
        let mut failed = vec![];
        for (path, location) in paths.into_iter().zip(locations) {
            match location {
                Some(location) => {
                    map.insert(path, location);
                }
                None => failed.push(path),
            }
        }
        failed
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = trashed;
        paths.into_iter().filter(|path| trash::delete(path).is_err()).collect()
    }
}

/// Moves the files back from the trash and returns the ones that could not be restored.
pub fn restore(paths: Vec<String>, trashed: &TrashedFiles) -> Vec<String> {
    #[cfg(target_os = "macos")]
    {
        let mut map = trashed.0.lock().unwrap();
        paths
            .into_iter()
            .filter(|path| {
                let Some(location) = map.get(path) else { return true };
                // rename would silently replace a file that took the original's place
                if std::path::Path::new(path).exists() || std::fs::rename(location, path).is_err() {
                    return true;
                }
                map.remove(path);
                false
            })
            .collect()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = trashed;
        let Ok(items) = trash::os_limited::list() else { return paths };
        paths
            .into_iter()
            .filter(|path| {
                // the newest one, if the same path was trashed more than once
                let item = items
                    .iter()
                    .filter(|item| item.original_path() == PathBuf::from(path))
                    .max_by_key(|item| item.time_deleted);
                match item {
                    Some(item) => trash::os_limited::restore_all([item.clone()]).is_err(),
                    None => true,
                }
            })
            .collect()
    }
}

/// Asks Finder to trash each file (keeps "Put Back" working) and returns where each one ended up.
/// shortcut: a file name containing a line break is reported as failed, fine for photos.
#[cfg(target_os = "macos")]
fn trash_with_finder(paths: &[String]) -> Vec<Option<PathBuf>> {
    let files = paths
        .iter()
        .map(|path| format!(r#"POSIX file "{}""#, path.replace('\\', r"\\").replace('"', r#"\""#)))
        .collect::<Vec<_>>()
        .join(", ");
    // one line per file, in order; an empty line for a file Finder could not trash
    let script = format!(
        r#"tell application "Finder"
    set out to {{}}
    repeat with f in {{ {files} }}
        try
            set end of out to POSIX path of ((delete f) as alias)
        on error
            set end of out to ""
        end try
    end repeat
end tell
set AppleScript's text item delimiters to linefeed
out as text"#
    );
    let output = std::process::Command::new("osascript").arg("-e").arg(script).output();
    let lines = match output {
        Ok(output) if output.status.success() => String::from_utf8_lossy(&output.stdout).into_owned(),
        _ => String::new(),
    };
    let mut lines = lines.trim_end_matches('\n').split('\n');
    paths
        .iter()
        .map(|_| lines.next().filter(|line| !line.is_empty()).map(PathBuf::from))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    // touches the real trash (and on macOS needs permission to control Finder): cargo test -- --ignored
    #[test]
    #[ignore]
    fn trash_and_restore() {
        let path = std::env::temp_dir().join(format!("image-organizer \"undo\" ä {}.txt", std::process::id()));
        std::fs::write(&path, "x").unwrap();
        let path = path.canonicalize().unwrap().to_string_lossy().into_owned();
        let trashed = TrashedFiles::default();

        assert!(trash(vec![path.clone()], &trashed).is_empty());
        assert!(!std::path::Path::new(&path).exists());
        assert_eq!(restore(vec![path.clone(), "/does/not/exist.jpg".into()], &trashed), vec!["/does/not/exist.jpg"]);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "x");
        std::fs::remove_file(&path).unwrap();
    }
}
