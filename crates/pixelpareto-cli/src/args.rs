//! Minimal argument parsing (flags with values, switches, positionals).

use std::str::FromStr;

pub struct Args {
    rest: Vec<String>,
}

impl Args {
    pub fn new(argv: Vec<String>) -> Self {
        Self { rest: argv }
    }

    /// Remove a boolean switch; true if present.
    pub fn flag(&mut self, names: &[&str]) -> bool {
        let before = self.rest.len();
        self.rest.retain(|a| !names.contains(&a.as_str()));
        self.rest.len() != before
    }

    /// Remove `--name value` or `--name=value`.
    pub fn value(&mut self, names: &[&str]) -> Result<Option<String>, String> {
        let mut found = None;
        let mut i = 0;
        while i < self.rest.len() {
            let a = &self.rest[i];
            if let Some(n) = names.iter().find(|n| a == *n) {
                if i + 1 >= self.rest.len() {
                    return Err(format!("{n} needs a value"));
                }
                found = Some(self.rest.remove(i + 1));
                self.rest.remove(i);
                continue;
            }
            if let Some((k, v)) = a.split_once('=')
                && names.contains(&k)
            {
                found = Some(v.to_string());
                self.rest.remove(i);
                continue;
            }
            i += 1;
        }
        Ok(found)
    }

    pub fn parsed<T: FromStr>(&mut self, names: &[&str]) -> Result<Option<T>, String> {
        match self.value(names)? {
            None => Ok(None),
            Some(v) => v
                .parse()
                .map(Some)
                .map_err(|_| format!("invalid value '{v}' for {}", names[0])),
        }
    }

    /// Remaining positionals; errors on leftover options.
    pub fn positionals(self) -> Result<Vec<String>, String> {
        if let Some(opt) = self.rest.iter().find(|a| a.starts_with('-') && a.len() > 1) {
            return Err(format!("unknown option '{opt}'"));
        }
        Ok(self.rest)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_mixed_arguments() {
        let mut a = Args::new(
            ["-q", "85", "--measure", "dir", "--chroma=444"]
                .map(String::from)
                .to_vec(),
        );
        assert_eq!(a.parsed::<f32>(&["-q", "--quality"]).unwrap(), Some(85.0));
        assert_eq!(a.value(&["--chroma"]).unwrap().as_deref(), Some("444"));
        assert!(a.flag(&["--measure"]));
        assert!(!a.flag(&["--dry-run"]));
        assert_eq!(a.positionals().unwrap(), vec!["dir"]);
    }

    #[test]
    fn rejects_unknown_options_and_missing_values() {
        let a = Args::new(vec!["--bogus".into()]);
        assert!(a.positionals().is_err());
        let mut a = Args::new(vec!["-q".into()]);
        assert!(a.value(&["-q"]).is_err());
    }
}
