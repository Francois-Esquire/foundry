use thiserror::Error;
use unicode_ident::{is_xid_continue, is_xid_start};

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum FacetError {
    #[error("facet must not be empty")]
    Empty,
    #[error("facet must not have leading or trailing whitespace")]
    SurroundingWhitespace,
    #[error("facet must use forward slashes, not backslashes")]
    Backslash,
    #[error("facet must be relative to the workspace root")]
    NotRelative,
    #[error("facet must not contain glob or negation characters")]
    PatternCharacters,
    #[error("facet must contain at most one '#'")]
    MultipleHashes,
    #[error("symbol facet must name a file path before '#'")]
    EmptyPathBeforeHash,
    #[error("facet path contains an empty, '.', or '..' segment")]
    InvalidPathSegment,
    #[error("facet symbol '{0}' is not a valid ECMAScript identifier")]
    InvalidSymbol(String),
}

pub fn validate_facet(facet: &str) -> Result<(), FacetError> {
    if facet.is_empty() {
        return Err(FacetError::Empty);
    }
    if facet.trim() != facet {
        return Err(FacetError::SurroundingWhitespace);
    }
    if facet.contains('\\') {
        return Err(FacetError::Backslash);
    }
    let bytes = facet.as_bytes();
    if facet.starts_with('/')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
    {
        return Err(FacetError::NotRelative);
    }
    if facet.contains('*') || facet.contains('?') || facet.starts_with('!') {
        return Err(FacetError::PatternCharacters);
    }

    let mut parts = facet.split('#');
    let path = parts.next().unwrap_or("");
    let symbol = parts.next();
    if parts.next().is_some() {
        return Err(FacetError::MultipleHashes);
    }
    if symbol.is_some() && path.is_empty() {
        return Err(FacetError::EmptyPathBeforeHash);
    }
    if path
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Err(FacetError::InvalidPathSegment);
    }
    if let Some(sym) = symbol
        && !is_ecmascript_identifier(sym)
    {
        return Err(FacetError::InvalidSymbol(sym.to_owned()));
    }
    Ok(())
}

#[must_use]
pub fn covers(facet: &str, place: &str) -> bool {
    if facet.contains('#') {
        return facet == place;
    }
    let path = place.split('#').next().unwrap_or(place);
    path == facet
        || (path.len() > facet.len()
            && path.starts_with(facet)
            && path.as_bytes()[facet.len()] == b'/')
}

fn is_ecmascript_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    let valid_start = first == '$' || first == '_' || is_xid_start(first);
    if !valid_start {
        return false;
    }
    chars.all(|c| c == '$' || c == '_' || c == '\u{200C}' || c == '\u{200D}' || is_xid_continue(c))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_facets_and_segment_coverage() {
        assert!(validate_facet("packages/core/src/index.ts#WorkspaceId").is_ok());
        assert!(validate_facet("packages/core").is_ok());
        assert_eq!(
            validate_facet("packages/core/"),
            Err(FacetError::InvalidPathSegment)
        );
        assert_eq!(
            validate_facet("packages/*"),
            Err(FacetError::PatternCharacters)
        );
        assert_eq!(validate_facet("#Foo"), Err(FacetError::EmptyPathBeforeHash));
        assert_eq!(
            validate_facet("a.ts#123"),
            Err(FacetError::InvalidSymbol("123".into()))
        );

        assert!(covers("packages/a", "packages/a"));
        assert!(covers("packages/a", "packages/a/src/foo.ts#bar"));
        assert!(!covers("packages/a", "packages/ab/src/foo.ts"));
        assert!(covers("a.ts#Foo", "a.ts#Foo"));
        assert!(!covers("a.ts#Foo", "a.ts#FooBar"));
    }
}
