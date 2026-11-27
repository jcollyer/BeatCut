//! Finds media files inside folders picked with "Add folder".
//!
//! * Recursive. Hidden entries (a leading dot) are skipped, which also drops
//!   the `._name.mov` AppleDouble files macOS writes on exFAT camera cards.
//! * Symlinked folders aren't followed (no loops); symlinked files are kept.
//! * Extensions match case-insensitively (`CLIP.MP4`).
//! * Results are in natural order (`clip2` before `clip10`), folder by folder,
//!   since songs play in bin order when song shuffle is off.
//! * Unreadable subfolders are skipped; an unreadable picked folder is an error.
//! * Stops at MAX_FILES so picking a huge folder by mistake can't flood a bin.

use serde::Serialize;
use std::cmp::Ordering;
use std::fs;
use std::path::{Path, PathBuf};

pub const MAX_FILES: usize = 2000;

#[derive(Debug, Serialize, PartialEq)]
pub struct MediaScan {
    pub files: Vec<String>,
    /// true when MAX_FILES was reached and the rest were left out.
    pub truncated: bool,
}

pub fn list_media_files(folders: &[String], extensions: &[String]) -> Result<MediaScan, String> {
    let exts: Vec<String> = extensions.iter().map(|e| e.trim_start_matches('.').to_lowercase()).collect();
    let mut scan = MediaScan { files: Vec::new(), truncated: false };
    for folder in folders {
        let root = Path::new(folder);
        let entries = read_sorted(root).map_err(|e| format!("could not read {folder}: {e}"))?;
        walk(entries, &exts, &mut scan);
        if scan.truncated {
            break;
        }
    }
    Ok(scan)
}

fn walk(entries: Vec<PathBuf>, exts: &[String], scan: &mut MediaScan) {
    let mut subdirs = Vec::new();
    for path in entries {
        let Ok(meta) = fs::symlink_metadata(&path) else { continue };
        if meta.is_dir() {
            subdirs.push(path);
            continue;
        }
        // A symlink counts if it points at a file; a symlinked folder doesn't.
        let is_file = meta.is_file() || (meta.file_type().is_symlink() && path.is_file());
        if is_file && has_ext(&path, exts) {
            if scan.files.len() >= MAX_FILES {
                scan.truncated = true;
                return;
            }
            scan.files.push(path.to_string_lossy().to_string());
        }
    }
    // A folder's own files first, then its subfolders.
    for dir in subdirs {
        if let Ok(children) = read_sorted(&dir) {
            walk(children, exts, scan);
        }
        if scan.truncated {
            return;
        }
    }
}

/// Visible entries of `dir`, in natural order.
fn read_sorted(dir: &Path) -> std::io::Result<Vec<PathBuf>> {
    let mut paths: Vec<PathBuf> = fs::read_dir(dir)?
        .filter_map(|e| e.ok())
        .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
        .map(|e| e.path())
        .collect();
    paths.sort_by(|a, b| natural_cmp(&name(a), &name(b)));
    Ok(paths)
}

fn name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default()
}

fn has_ext(path: &Path, exts: &[String]) -> bool {
    path.extension()
        .map(|e| exts.contains(&e.to_string_lossy().to_lowercase()))
        .unwrap_or(false)
}

/// Compares runs of digits by value, everything else by character.
fn natural_cmp(a: &str, b: &str) -> Ordering {
    let (mut a, mut b) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (a.peek().copied(), b.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(x), Some(y)) if x.is_ascii_digit() && y.is_ascii_digit() => {
                let take = |it: &mut std::iter::Peekable<std::str::Chars>| {
                    let mut s = String::new();
                    while let Some(c) = it.peek().copied().filter(char::is_ascii_digit) {
                        s.push(c);
                        it.next();
                    }
                    s
                };
                let (na, nb) = (take(&mut a), take(&mut b));
                let (ta, tb) = (na.trim_start_matches('0'), nb.trim_start_matches('0'));
                let ord = ta.len().cmp(&tb.len()).then_with(|| ta.cmp(tb)).then_with(|| na.len().cmp(&nb.len()));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            (Some(x), Some(y)) => {
                if x != y {
                    return x.cmp(&y);
                }
                a.next();
                b.next();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("beatcut-scan-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn touch(root: &Path, rel: &str) {
        let p = root.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, b"").unwrap();
    }

    fn rel(root: &Path, scan: &MediaScan) -> Vec<String> {
        scan.files
            .iter()
            .map(|f| Path::new(f).strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"))
            .collect()
    }

    #[test]
    fn finds_media_recursively_in_natural_order() {
        let root = tempdir("walk");
        for f in [
            "clip10.mov", "clip2.MOV", "notes.txt", "._clip2.MOV", ".hidden.mov",
            "day2/b.mp4", "day2/a.mp4", "day10/a.mp4", ".cache/x.mov", "day2/deeper/c.mkv",
        ] {
            touch(&root, f);
        }
        let exts = vec!["mov".into(), ".mp4".into(), "MKV".into()];
        let scan = list_media_files(&[root.to_string_lossy().to_string()], &exts).unwrap();
        assert_eq!(
            rel(&root, &scan),
            ["clip2.MOV", "clip10.mov", "day2/a.mp4", "day2/b.mp4", "day2/deeper/c.mkv", "day10/a.mp4"]
        );
        assert!(!scan.truncated);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn does_not_follow_symlinked_folders() {
        let root = tempdir("link");
        touch(&root, "real/a.wav");
        std::os::unix::fs::symlink(root.join("real"), root.join("loop")).unwrap();
        std::os::unix::fs::symlink(root.join("real/a.wav"), root.join("b.wav")).unwrap();
        let scan = list_media_files(&[root.to_string_lossy().to_string()], &["wav".into()]).unwrap();
        assert_eq!(rel(&root, &scan), ["b.wav", "real/a.wav"]);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn stops_at_the_cap() {
        let root = tempdir("cap");
        for i in 0..MAX_FILES + 5 {
            touch(&root, &format!("s{i}.mp3"));
        }
        let scan = list_media_files(&[root.to_string_lossy().to_string()], &["mp3".into()]).unwrap();
        assert_eq!(scan.files.len(), MAX_FILES);
        assert!(scan.truncated);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn missing_folder_is_an_error() {
        let err = list_media_files(&["/no/such/beatcut/folder".into()], &["mp3".into()]).unwrap_err();
        assert!(err.contains("/no/such/beatcut/folder"));
    }

    #[test]
    fn natural_order() {
        let mut v = vec!["a10", "a2", "a02", "b1", "a1x", "a"];
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v, ["a", "a1x", "a2", "a02", "a10", "b1"]);
    }
}
