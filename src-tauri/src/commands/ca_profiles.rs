//! Read and update the one profile block shared with nhctl. Never rewrite a
//! profile unless the entire managed section can be parsed without losing text.
use super::{
    is_tracked_devtool_env_var, paths_match_managed_bundle, read_safe_profile_text,
    write_unix_profile_atomic, MAX_UNIX_PROFILE_BYTES,
};
use std::collections::BTreeMap;
use std::ops::Range;
use std::path::{Path, PathBuf};

pub(super) const UNIX_CA_BLOCK_BEGIN: &str = "# BEGIN networkhelper-ca";
pub(super) const UNIX_CA_BLOCK_END: &str = "# END networkhelper-ca";
type Vars = BTreeMap<String, String>;

#[derive(Default)]
pub(super) struct Profile {
    pub managed: Vars,
    pub external: Vars,
    range: Option<Range<usize>>,
}

/// Do not let profile order hide a conflicting value or a live reference.
pub(super) fn merge_values(target: &mut Vars, values: Vars) -> Result<(), String> {
    for (key, value) in values {
        if target.get(&key).is_some_and(|old| old != &value) {
            return Err(format!("Conflicting {key} assignments in shell profiles. Resolve the custom setting before retrying."));
        }
        target.insert(key, value);
    }
    Ok(())
}

fn format_unix_export_line(key: &str, value: &str) -> Result<String, String> {
    if !is_tracked_devtool_env_var(key)
        || value.trim().is_empty()
        || value.chars().any(char::is_control)
    {
        return Err(format!("Invalid CA environment assignment for '{key}'"));
    }
    Ok(format!("export {key}='{}'", value.replace('\'', r"'\''")))
}

fn unquote(raw: &str) -> String {
    let raw = raw.trim();
    if let Some(inner) = raw.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')) {
        return inner.replace(r"'\''", "'");
    }
    // Desktop versions prior to the shared POSIX format wrote double quotes.
    if let Some(inner) = raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '\\' && matches!(chars.peek(), Some('"' | '\\' | '$' | '\x60')) {
                out.push(chars.next().unwrap());
            } else {
                out.push(ch);
            }
        }
        return out;
    }
    raw.to_string()
}

pub(super) fn parse_unix_profile_ca_vars(content: &str) -> Result<Profile, String> {
    let invalid = "Malformed networkhelper-ca block. Repair its BEGIN/END markers and move custom shell content outside the block before retrying.";
    let mut profile = Profile::default();
    let mut start = None;
    let mut offset = 0;
    for raw in content.split_inclusive('\n') {
        let line = raw.trim();
        let pos = offset;
        offset += raw.len();
        match line {
            UNIX_CA_BLOCK_BEGIN => {
                if start.is_some() || profile.range.is_some() {
                    return Err(invalid.into());
                }
                start = Some(pos);
            }
            UNIX_CA_BLOCK_END => {
                profile.range = Some(start.take().ok_or(invalid)?..offset);
            }
            "" => {}
            _ => {
                let assignment = line
                    .strip_prefix("export")
                    .filter(|rest| rest.starts_with(char::is_whitespace))
                    .unwrap_or(line)
                    .trim_start();
                let pair = assignment
                    .split_once('=')
                    .filter(|(k, _)| is_tracked_devtool_env_var(k.trim()));
                if start.is_some() {
                    let (key, value) = pair.ok_or(invalid)?;
                    if !line.starts_with("export ") || profile.managed.contains_key(key) {
                        return Err(invalid.into());
                    }
                    let val = unquote(value);
                    // Refuse to discard any comment or command a user added to a generated line.
                    let legacy = val
                        .replace('\\', "\\\\")
                        .replace('"', "\\\"")
                        .replace('$', "\\$")
                        .replace('\x60', "\\\x60");
                    if line != format_unix_export_line(key, &val)?
                        && line != format!("export {key}=\"{legacy}\"")
                        && !(line == format!("export {key}={val}")
                            && val
                                .chars()
                                .all(|c| c.is_ascii_alphanumeric() || "/.-_:+".contains(c)))
                    {
                        return Err(invalid.into());
                    }
                    profile.managed.insert(key.to_string(), val);
                } else if let Some((key, value)) = pair {
                    merge_values(
                        &mut profile.external,
                        Vars::from([(key.trim().to_string(), unquote(value))]),
                    )?;
                }
            }
        }
    }
    if start.is_some() {
        return Err(invalid.into());
    }
    Ok(profile)
}

pub(super) fn update_unix_profile_ca_block(
    content: &str,
    managed: &Vars,
) -> Result<String, String> {
    let profile = parse_unix_profile_ca_vars(content)?;
    let eol = if content.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut block = String::new();
    if !managed.is_empty() {
        if profile.range.is_none() && !content.is_empty() && !content.ends_with('\n') {
            block.push_str(eol);
        }
        block.push_str(UNIX_CA_BLOCK_BEGIN);
        block.push_str(eol);
        for (key, value) in managed {
            block.push_str(&format_unix_export_line(key, value)?);
            block.push_str(eol);
        }
        block.push_str(UNIX_CA_BLOCK_END);
        block.push_str(eol);
    }
    let mut out = content.to_owned();
    out.replace_range(
        profile.range.unwrap_or(content.len()..content.len()),
        &block,
    );
    if out.len() as u64 > MAX_UNIX_PROFILE_BYTES {
        return Err("Profile would exceed the supported size limit.".into());
    }
    Ok(out)
}

pub(super) struct ProfileEdit {
    path: PathBuf,
    original: Option<String>,
    updated: String,
}

pub(super) fn plan_profile_edits(
    paths: Vec<PathBuf>,
    vars: &[&str],
    bundle: &Path,
    apply: bool,
) -> Result<Vec<ProfileEdit>, String> {
    let mut edits = Vec::new();
    for path in paths {
        let original = read_safe_profile_text(&path)?;
        let text = original.as_deref().unwrap_or_default();
        let profile =
            parse_unix_profile_ca_vars(text).map_err(|err| format!("{}: {err}", path.display()))?;
        let mut managed = profile.managed;
        let before = managed.clone();
        for &key in vars {
            let ours = managed
                .get(key)
                .is_some_and(|v| paths_match_managed_bundle(v, bundle, false));
            if apply {
                if profile.external.contains_key(key) || (managed.contains_key(key) && !ours) {
                    return Err(format!("Preserving existing {key} in {}. Resolve the custom setting before retrying.", path.display()));
                }
                managed.insert(key.into(), bundle.to_string_lossy().into_owned());
            } else if ours {
                managed.remove(key);
            }
        }
        if before != managed {
            let updated = update_unix_profile_ca_block(text, &managed)?;
            edits.push(ProfileEdit {
                path,
                original,
                updated,
            });
        }
    }
    Ok(edits)
}

pub(super) fn commit_profile_edits(edits: Vec<ProfileEdit>) -> Result<(), String> {
    for edit in edits {
        if read_safe_profile_text(&edit.path)? != edit.original {
            return Err(format!(
                "{} changed while preparing CA settings. Retry.",
                edit.path.display()
            ));
        }
        write_unix_profile_atomic(&edit.path, &edit.updated)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_incomplete_nested_duplicate_and_unowned_blocks_before_writing() {
        let (begin, end) = (UNIX_CA_BLOCK_BEGIN, UNIX_CA_BLOCK_END);
        for text in [
            format!("{begin}\nexport NODE_EXTRA_CA_CERTS=managed.pem\nexport USER_CUSTOM=keep\nalias useme='echo keep'\n"),
            format!("{begin}\n{begin}\n{end}\n"),
            format!("{begin}\n{end}\n{begin}\n{end}"),
            format!("{begin}\nalias ll='ls -la'\n{end}"),
            format!("{end}\n{begin}"),
        ] {
            assert!(update_unix_profile_ca_block(&text, &Vars::new()).is_err());
        }
    }

    #[test]
    fn keeps_unrelated_text_and_round_trips_both_quote_formats() {
        let key = "NODE_EXTRA_CA_CERTS";
        let path = "/home/a'b/$x/ca\\bundle.pem";
        let original = "\r\nalias ll='ls -la'\r\n\r\n";
        let vars = Vars::from([(key.into(), path.into())]);
        let content = update_unix_profile_ca_block(original, &vars).unwrap();
        assert!(content.contains(r"export NODE_EXTRA_CA_CERTS='/home/a'\''b/$x/ca\bundle.pem'"));
        assert_eq!(parse_unix_profile_ca_vars(&content).unwrap().managed, vars);
        let legacy = format!("{UNIX_CA_BLOCK_BEGIN}\nexport {key}=\"/home/a'b/\\$x/ca\\\\bundle.pem\"\n{UNIX_CA_BLOCK_END}");
        assert_eq!(parse_unix_profile_ca_vars(&legacy).unwrap().managed, vars);
        assert_eq!(
            update_unix_profile_ca_block(&content, &Vars::new()).unwrap(),
            original
        );
    }

    #[test]
    fn mixed_desktop_and_nhctl_ownership_survives_partial_removal() {
        let root = std::env::temp_dir().join(format!("nh-mixed-ca-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join(".profile");
        let desktop = Path::new("/home/me/.local/share/NetworkHelper Desktop/ca.pem");
        let tui = "/home/O'Neil/.config/networkhelper/ca-bundle.pem";
        let text = format!(
            "{UNIX_CA_BLOCK_BEGIN}\nexport NODE_EXTRA_CA_CERTS=\"{}\"\nexport CARGO_HTTP_CAINFO='/home/O'\\''Neil/.config/networkhelper/ca-bundle.pem'\n{UNIX_CA_BLOCK_END}\n",
            desktop.display()
        );
        std::fs::write(&path, &text).unwrap();
        let edit = |key, apply| plan_profile_edits(vec![path.clone()], &[key], desktop, apply);
        assert!(edit("CARGO_HTTP_CAINFO", true).is_err());
        assert!(edit("CARGO_HTTP_CAINFO", false).unwrap().is_empty());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        commit_profile_edits(edit("NODE_EXTRA_CA_CERTS", false).unwrap()).unwrap();
        let profile = parse_unix_profile_ca_vars(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            profile.managed,
            Vars::from([("CARGO_HTTP_CAINFO".into(), tui.into())])
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn repeated_custom_exports_and_conflicting_login_profiles_are_not_flattened() {
        let text = "export\tSSL_CERT_FILE='managed.pem'\nSSL_CERT_FILE=other.pem\n";
        assert!(parse_unix_profile_ca_vars(text).is_err());
        let mut vars = Vars::from([("SSL_CERT_FILE".into(), "managed.pem".into())]);
        let other = Vars::from([("SSL_CERT_FILE".into(), "other.pem".into())]);
        assert!(merge_values(&mut vars, other).is_err());
        assert_eq!(vars["SSL_CERT_FILE"], "managed.pem");
    }

    #[test]
    fn preflights_all_targets_and_rejects_new_user_edits() {
        let root = std::env::temp_dir().join(format!("nh-ca-plan-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let a = root.join(".profile");
        let b = root.join(".zshrc");
        let bundle = root.join("managed.pem");
        let vars = ["NODE_EXTRA_CA_CERTS"];
        let plan = || plan_profile_edits(vec![a.clone(), b.clone()], &vars, &bundle, true);
        std::fs::write(&a, "# unrelated\n").unwrap();
        for text in [
            "# BEGIN networkhelper-ca\n",
            "export NODE_EXTRA_CA_CERTS='custom.pem'\n",
        ] {
            std::fs::write(&b, text).unwrap();
            assert!(plan().is_err());
            assert_eq!(std::fs::read_to_string(&a).unwrap(), "# unrelated\n");
        }
        std::fs::write(&b, "").unwrap();
        let edits = plan().unwrap();
        std::fs::write(&a, "# new edit").unwrap();
        assert!(commit_profile_edits(edits).is_err());
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "# new edit");
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "");
        std::fs::remove_dir_all(root).unwrap();
    }
}
