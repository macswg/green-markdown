//! File ▸ Open Recent: the last few files opened or saved, remembered across
//! launches, with a Clear Recents item.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::menu::{MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use crate::AppState;

/// How many files the menu lists.
const MAX: usize = 3;
const ITEM_PREFIX: &str = "recent_";
const CLEAR_ID: &str = "clear_recent";

#[derive(Default)]
pub(crate) struct Recent {
    /// Most recent first.
    paths: Mutex<Vec<PathBuf>>,
    menu: Mutex<Option<Submenu<Wry>>>,
}

/// Moves `path` to the front of `list`, keeping at most `MAX` entries.
fn remember(list: &mut Vec<PathBuf>, path: PathBuf) {
    list.retain(|p| *p != path);
    list.insert(0, path);
    list.truncate(MAX);
}

/// Menu text for `path`: the file name, then its folder (`~` for home).
fn label(path: &Path, home: Option<&Path>) -> String {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let dir = path
        .parent()
        .map(|d| d.to_string_lossy().into_owned())
        .unwrap_or_default();
    // Canonical Windows paths carry a verbatim prefix nobody wants to read.
    let dir = dir.strip_prefix(r"\\?\").unwrap_or(&dir);
    let home = home.map(|h| h.to_string_lossy().into_owned());
    let dir = match home.as_deref().and_then(|h| dir.strip_prefix(h)) {
        Some("") => "~".to_string(),
        Some(rest) if rest.starts_with(['/', '\\']) => format!("~{rest}"),
        _ => dir.to_string(),
    };
    let text = if dir.is_empty() {
        name
    } else {
        format!("{name} — {dir}")
    };
    // A lone "&" marks a keyboard mnemonic in menu text.
    text.replace('&', "&&")
}

fn recent_file(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("recent.json"))
}

fn parse(text: &str) -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = serde_json::from_str::<Vec<String>>(text)
        .unwrap_or_default()
        .into_iter()
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .collect();
    paths.truncate(MAX);
    paths
}

pub(crate) fn load(app: &AppHandle) {
    let paths = recent_file(app)
        .and_then(|f| fs::read_to_string(f).ok())
        .map(|t| parse(&t))
        .unwrap_or_default();
    *app.state::<AppState>().recent.paths.lock().unwrap() = paths;
}

fn save(app: &AppHandle, paths: &[PathBuf]) {
    let list: Vec<String> = paths
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    if let (Some(file), Ok(json)) = (recent_file(app), serde_json::to_string(&list)) {
        if let Some(dir) = file.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let _ = fs::write(file, json);
    }
}

/// Applies `change` to the list, then saves it and rebuilds the menu.
fn update(app: &AppHandle, change: impl FnOnce(&mut Vec<PathBuf>)) {
    let paths = {
        let state = app.state::<AppState>();
        let mut paths = state.recent.paths.lock().unwrap();
        let before = paths.clone();
        change(&mut paths);
        if *paths == before {
            return;
        }
        paths.clone()
    };
    save(app, &paths);
    if let Err(e) = refresh(app) {
        eprintln!("gmd: could not update the Open Recent menu: {e}");
    }
}

/// Records that `path` was opened or saved.
pub(crate) fn record(app: &AppHandle, path: &Path) {
    update(app, |paths| remember(paths, path.to_path_buf()));
}

/// Drops `path` from the list (it was renamed or no longer exists).
pub(crate) fn forget(app: &AppHandle, path: &Path) {
    update(app, |paths| paths.retain(|p| p != path));
}

/// The File ▸ Open Recent submenu; kept so later changes can rebuild it.
pub(crate) fn submenu(app: &AppHandle) -> tauri::Result<Submenu<Wry>> {
    let menu = Submenu::new(app, "Open Recent", true)?;
    *app.state::<AppState>().recent.menu.lock().unwrap() = Some(menu.clone());
    refresh(app)?;
    Ok(menu)
}

fn refresh(app: &AppHandle) -> tauri::Result<()> {
    let state = app.state::<AppState>();
    // Clone out of the locks: menu calls hop to the main thread.
    let Some(menu) = state.recent.menu.lock().unwrap().clone() else {
        return Ok(());
    };
    let paths = state.recent.paths.lock().unwrap().clone();

    while menu.remove_at(0)?.is_some() {}
    let home = app.path().home_dir().ok();
    for (i, path) in paths.iter().enumerate() {
        let id = format!("{ITEM_PREFIX}{i}");
        let text = label(path, home.as_deref());
        menu.append(&MenuItem::with_id(app, id, text, true, None::<&str>)?)?;
    }
    if !paths.is_empty() {
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }
    menu.append(&MenuItem::with_id(
        app,
        CLEAR_ID,
        "Clear Recents",
        !paths.is_empty(),
        None::<&str>,
    )?)
}

/// Handles the Open Recent items; returns false for other ids.
pub(crate) fn handle_menu(app: &AppHandle, id: &str) -> bool {
    if id == CLEAR_ID {
        update(app, Vec::clear);
        return true;
    }
    let Some(index) = id
        .strip_prefix(ITEM_PREFIX)
        .and_then(|n| n.parse::<usize>().ok())
    else {
        return false;
    };
    let path = {
        let state = app.state::<AppState>();
        let paths = state.recent.paths.lock().unwrap();
        paths.get(index).cloned()
    };
    let Some(path) = path else {
        return true;
    };
    if path.is_file() {
        let reuse = crate::focused_window(app).map(|w| w.label().to_string());
        crate::open_path(app, path, reuse);
    } else {
        forget(app, &path);
        app.dialog()
            .message(format!(
                "“{}” can't be found. It may have been moved, renamed or deleted, or its drive isn't connected.",
                path.display()
            ))
            .title("Open Recent")
            .kind(MessageDialogKind::Warning)
            .show(|_| {});
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remember_moves_to_front_and_caps() {
        let mut list = Vec::new();
        for name in ["a", "b", "c", "d", "b"] {
            remember(&mut list, PathBuf::from(name));
        }
        let expected: Vec<PathBuf> = ["b", "d", "c"].into_iter().map(PathBuf::from).collect();
        assert_eq!(list, expected);
        assert_eq!(list.len(), MAX);
    }

    #[test]
    fn labels_show_name_then_folder() {
        let home = Path::new("/Users/me");
        assert_eq!(
            label(Path::new("/Users/me/docs/notes.md"), Some(home)),
            "notes.md — ~/docs"
        );
        assert_eq!(label(Path::new("/Users/me/a.md"), Some(home)), "a.md — ~");
        assert_eq!(
            label(Path::new("/Users/meg/a.md"), Some(home)),
            "a.md — /Users/meg"
        );
        assert_eq!(
            label(Path::new("/srv/r&d/q&a.md"), None),
            "q&&a.md — /srv/r&&d"
        );
    }

    #[test]
    fn parse_tolerates_bad_files_and_caps() {
        assert!(parse("not json").is_empty());
        assert!(parse("{\"a\":1}").is_empty());
        assert_eq!(parse("[\"/a\",\"\",\"/b\"]").len(), 2);
        assert_eq!(parse("[\"/a\",\"/b\",\"/c\",\"/d\",\"/e\"]").len(), MAX);
    }
}
