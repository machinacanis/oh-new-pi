use crate::Result;
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    ops::Range,
    path::{Component, Path, PathBuf},
};
use tree_sitter::{Language, Parser};

#[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Index {
    pub files: BTreeMap<String, FileInfo>,
    pub markers: BTreeMap<String, Vec<Location>>,
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct FileInfo {
    pub digest: String,
    pub symbols: BTreeMap<String, Vec<usize>>,
    pub imports: BTreeSet<String>,
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct Location {
    pub path: String,
    pub line: usize,
    pub symbol: Option<String>,
}

impl Index {
    pub fn importers(&self, paths: &BTreeSet<String>) -> BTreeSet<String> {
        let mut reverse = BTreeMap::<&str, Vec<&str>>::new();
        for (file, info) in &self.files {
            for target in &info.imports {
                reverse.entry(target).or_default().push(file);
            }
        }
        let mut inferred = BTreeSet::new();
        let mut queue = paths.iter().map(String::as_str).collect::<Vec<_>>();
        while let Some(path) = queue.pop() {
            for &source in reverse.get(path).into_iter().flatten() {
                if !paths.contains(source) && inferred.insert(source.to_owned()) {
                    queue.push(source);
                }
            }
        }
        inferred
    }
}

pub fn valid_id(id: &str) -> bool {
    id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

pub fn safe_scope(value: &str) -> bool {
    let p = Path::new(value);
    !value.is_empty()
        && !value.contains('\\')
        && p.components().all(|c| matches!(c, Component::Normal(_)))
        && !p.starts_with(".omp/onp")
        && !p.starts_with(".git")
        && !Path::new(".omp/onp").starts_with(p)
}

fn language(path: &Path) -> Option<Language> {
    Some(match path.extension()?.to_str()? {
        "rs" => tree_sitter_rust::LANGUAGE.into(),
        "py" | "pyi" => tree_sitter_python::LANGUAGE.into(),
        "ts" | "mts" | "cts" => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        "tsx" => tree_sitter_typescript::LANGUAGE_TSX.into(),
        "js" | "jsx" | "mjs" | "cjs" => tree_sitter_javascript::LANGUAGE.into(),
        _ => return None,
    })
}

#[derive(Default)]
struct Syntax {
    symbols: BTreeMap<String, Vec<usize>>,
    imports: Vec<String>,
    markers: Vec<(String, usize, Range<usize>)>,
}

fn parse(parser: &mut Parser, path: &Path, bytes: &[u8]) -> Result<Syntax> {
    let mut syntax = Syntax::default();
    let Some(language) = language(path) else {
        return Ok(syntax);
    };
    parser.set_language(&language)?;
    let tree = parser
        .parse(bytes, None)
        .ok_or("source parsing cancelled")?;
    let mut cursor = tree.walk();
    loop {
        let node = cursor.node();
        let line = node.start_position().row + 1;
        let field = |key| {
            node.child_by_field_name(key)
                .and_then(|n| n.utf8_text(bytes).ok())
        };
        match node.kind() {
            "line_comment" | "comment" => {
                let start = node.start_byte() - node.start_position().column;
                let end = bytes[node.end_byte()..]
                    .iter()
                    .position(|b| *b == b'\n')
                    .map_or(bytes.len(), |i| node.end_byte() + i + 1);
                let text = std::str::from_utf8(&bytes[start..end])?.trim();
                if !node.is_error()
                    && !node.parent().is_some_and(|p| p.is_error())
                    && let Some(id) = text
                        .strip_prefix("// @onp ")
                        .or_else(|| text.strip_prefix("# @onp "))
                        .map(str::trim)
                        .filter(|id| valid_id(id))
                {
                    syntax.markers.push((id.into(), line, start..end));
                }
            }
            "import_statement" | "export_statement" => {
                if let Some(spec) = field("source")
                    .map(|s| s.trim_matches(['\'', '"']))
                    .filter(|s| s.starts_with('.'))
                {
                    syntax.imports.push(spec.into());
                }
            }
            "import_from_statement" => {
                if let Some(module) = field("module_name").filter(|s| s.starts_with('.')) {
                    let name = module.trim_start_matches('.');
                    let depth = module.len() - name.len();
                    syntax.imports.push(format!(
                        "{}{}",
                        "../".repeat(depth - 1),
                        name.replace('.', "/")
                    ));
                }
            }
            "function_item"
            | "struct_item"
            | "enum_item"
            | "trait_item"
            | "type_item"
            | "mod_item"
            | "function_definition"
            | "class_definition"
            | "class_declaration"
            | "function_declaration"
            | "method_definition"
            | "interface_declaration"
            | "type_alias_declaration"
            | "variable_declarator" => {
                if let Some(name) = field("name") {
                    syntax.symbols.entry(name.into()).or_default().push(line);
                    if node.kind() == "mod_item" && node.child_by_field_name("body").is_none() {
                        let stem = path
                            .file_stem()
                            .and_then(|s| s.to_str())
                            .unwrap_or_default();
                        let module = if matches!(stem, "main" | "lib" | "mod") {
                            name.into()
                        } else {
                            format!("{stem}/{name}")
                        };
                        syntax.imports.push(module);
                    }
                }
            }
            _ => {}
        }
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return Ok(syntax);
            }
        }
    }
}

fn paths(root: &Path) -> Result<Vec<PathBuf>> {
    let metadata = root.join(".omp/onp");
    let walker = WalkBuilder::new(root)
        .hidden(false)
        .require_git(false)
        .git_global(false)
        .parents(false)
        .filter_entry(move |e| {
            if e.depth() == 0 {
                return true;
            }
            let name = e.file_name().to_string_lossy();
            !matches!(
                name.as_ref(),
                ".git" | "target" | "node_modules" | "__pycache__" | ".venv" | ".env"
            ) && !name.starts_with(".env.")
                && e.path() != metadata
        })
        .build();
    let mut files = Vec::new();
    for entry in walker {
        let entry = entry?;
        if entry.file_type().is_some_and(|t| t.is_file()) {
            files.push(entry.into_path());
        }
    }
    files.sort();
    Ok(files)
}

fn resolve_import(path: &Path, spec: &str, files: &BTreeMap<String, FileInfo>) -> Option<String> {
    let mut base = path.parent()?.to_path_buf();
    for part in Path::new(spec).components() {
        match part {
            Component::Normal(s) => base.push(s),
            Component::CurDir => {}
            Component::ParentDir if base.pop() => {}
            _ => return None,
        }
    }
    let name = base.to_str()?;
    let suffixes: &[&str] = match path.extension()?.to_str()? {
        "rs" => &[".rs", "/mod.rs"],
        "py" | "pyi" => &[".py", "/__init__.py"],
        _ => &[
            "",
            ".ts",
            ".tsx",
            ".js",
            ".jsx",
            "/index.ts",
            "/index.tsx",
            "/index.js",
        ],
    };
    suffixes
        .iter()
        .map(|suffix| format!("{name}{suffix}"))
        .find(|s| files.contains_key(s))
}

pub fn scan(root: &Path) -> Result<Index> {
    let mut index = Index::default();
    let mut parser = Parser::new();
    let mut imports = Vec::new();
    for file in paths(root)? {
        let path = file
            .strip_prefix(root)?
            .to_str()
            .ok_or("non-UTF-8 source path")?;
        let bytes = fs::read(&file)?;
        let syntax = parse(&mut parser, &file, &bytes)?;
        for (id, line, _) in syntax.markers {
            let symbol = syntax
                .symbols
                .iter()
                .flat_map(|(name, lines)| lines.iter().map(move |n| (n, name)))
                .filter(|(n, _)| **n > line && **n <= line + 3)
                .min_by_key(|(n, _)| **n)
                .map(|(_, name)| name.clone());
            index.markers.entry(id).or_default().push(Location {
                path: path.into(),
                line,
                symbol,
            });
        }
        for import in syntax.imports {
            imports.push((path.to_owned(), import));
        }
        index.files.insert(
            path.into(),
            FileInfo {
                digest: blake3::hash(&bytes).to_hex().to_string(),
                symbols: syntax.symbols,
                imports: BTreeSet::new(),
            },
        );
    }
    for (path, spec) in imports {
        if let Some(target) = resolve_import(Path::new(&path), &spec, &index.files) {
            index.files.get_mut(&path).unwrap().imports.insert(target);
        }
    }
    Ok(index)
}

pub fn export(root: &Path, destination: Option<&Path>) -> Result<Vec<String>> {
    let files = paths(root)?;
    if let Some(dir) = destination {
        fs::create_dir(dir)?;
    }
    let mut preview = Vec::new();
    let mut parser = Parser::new();
    for file in files {
        let relative = file.strip_prefix(root)?;
        let mut bytes = fs::read(&file)?;
        let syntax = parse(&mut parser, &file, &bytes)?;
        for (id, line, range) in syntax.markers.into_iter().rev() {
            preview.push(format!("{}:{line} {id}", relative.display()));
            if destination.is_some() {
                bytes.drain(range);
            }
        }
        if let Some(dir) = destination {
            let out = dir.join(relative);
            fs::create_dir_all(out.parent().unwrap())?;
            fs::write(&out, bytes)?;
            fs::set_permissions(out, file.metadata()?.permissions())?;
        }
    }
    Ok(preview)
}
