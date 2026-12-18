use super::*;

fn idx(json_text: &str, order: &[&str]) -> Index {
    let mut i = Index::new();
    json::load(&mut i, json_text.as_bytes()).unwrap();
    let order: Vec<String> = order.iter().map(|s| s.to_string()).collect();
    i.finish(&order);
    i
}

const SMALL: &str = r#"{"settings":{
  "thesession:10":{"tune_id":"thesession:1","meter":"4/4","mode":"Dmajor","abc":"","dance":"reel","contour":"OPQRSTOPQRSTUVOPQRSTOPQRST","source":"thesession"},
  "thesession:2":{"tune_id":"thesession:1","meter":"4/4","mode":"Dmajor","abc":"","dance":"reel","contour":"abcdefabcdefabcdefabcdefabcdef","source":"thesession"},
  "card:x:9":{"tune_id":"card:x","meter":"6/8","mode":"","abc":"","dance":"jig","contour":"cdecdecdecdecdecdecdecde","source":"card"},
  "bede:a":{"tune_id":"bede:1","meter":"","mode":"","abc":"q\"uote\\","dance":"","contour":""}
 },"aliases":{"thesession:1":["One","Un"],"bede:1":[]}, "id":"x", "other":[1,{"a":null}]}"#;

#[test]
fn loads_folds_and_orders_settings() {
    let i = idx(SMALL, &["card", "thesession"]);
    assert_eq!(i.len(), 4);
    // numeric ids in numeric order after the first colon
    let s: Vec<&str> = i.settings_of("thesession:1").iter().map(|&s| i.setting_id(s)).collect();
    assert_eq!(s, vec!["thesession:2", "thesession:10"]);
    assert_eq!(i.settings_of("nowhere"), &[] as &[u32]);
    assert_eq!(json::settings(&i, "nowhere"), "[]");
    assert_eq!(json::aliases(&i, "bede:1"), "[]");
    assert_eq!(json::aliases(&i, "card:x"), "[]");
    assert_eq!(json::aliases(&i, "thesession:1"), "[\"One\",\"Un\"]");
    // 'O' is index 40 -> 40 % 12 = 4 -> 'e'
    assert!(json::settings(&i, "thesession:1").contains("\"contour\":\"efghijefghij"));
    assert!(json::settings(&i, "bede:1").contains("\"abc\":\"q\\\"uote\\\\\""));
}

#[test]
fn short_and_empty_queries_never_panic() {
    let i = idx(SMALL, &[]);
    let mut p = Params::default();
    assert!(i.query(b"", None, &p, None, false, 20).is_empty());
    assert!(i.query(b"abc", None, &p, None, false, 20).is_empty());
    p.min_query_length = 0;
    // the empty query and a short one still answer (FolkFriend's aho-corasick path)
    let r = i.query(b"", None, &p, None, false, 20);
    assert_eq!(r.len(), 3);
    assert!(r.iter().all(|x| x.score == 0.0));
    let r = i.query(b"cde", None, &p, None, false, 20);
    assert_eq!(i.setting_id(r[0].setting), "card:x:9");
    // bytes outside the pitch classes: written key only
    let r = i.query("cdecdeZZcdecdecdecdecdecd\u{e9}".as_bytes(), None, &p, None, false, 20);
    assert!(r.iter().all(|x| x.transpose == 0));
    // empty index
    let e = idx("{}", &[]);
    assert!(e.query(b"abcdefabcdefabcdefabcdef", None, &p, None, false, 20).is_empty());
    assert_eq!(json::records(&e, &[]), "[]");
    // not JSON
    let mut bad = Index::new();
    assert!(json::load(&mut bad, b"{\"settings\":").is_err());
}

#[test]
fn shortlist_ignores_unknown_tunes() {
    let i = idx(SMALL, &["card"]);
    let p = Params::default();
    let sub = i.subset_of(&["card:x".to_string(), "nowhere".to_string(), "card:x".to_string()]);
    assert_eq!(sub.len(), 1);
    let r = i.query(b"cdecdecdecdecdecdecdecde", None, &p, Some(&sub), false, 20);
    assert_eq!(r.len(), 1);
    assert_eq!(r[0].score, 1.0);
}

#[test]
fn a_repeated_setting_id_keeps_the_last() {
    let mut i = Index::new();
    json::load(&mut i, br#"{"settings":{"s1":{"tune_id":"t1","meter":"","mode":"","abc":"","dance":"","contour":"abcdabcdabcdabcdabcdabcd"}}}"#).unwrap();
    json::load(&mut i, br#"{"settings":{"s1":{"tune_id":"t2","meter":"x","mode":"","abc":"","dance":"","contour":"ghijghijghijghijghijghij"}}}"#).unwrap();
    i.finish(&[]);
    assert_eq!(i.len(), 1);
    assert!(!i.has_tune("t1"));
    assert!(i.has_tune("t2"));
    let p = Params::default();
    let r = i.query(b"ghijghijghijghijghijghij", None, &p, None, false, 20);
    assert_eq!(r.len(), 1);
    assert_eq!(r[0].score, 1.0);
    assert_eq!(i.meter(r[0].setting), "x");
}

/// A setting read in a loop: a window over its end and its start aligns whole; the grams over
/// the end are in the n-gram pass; off, nothing moves.
#[test]
fn the_loop_aligns_a_window_over_the_end() {
    // a 32-symbol tune, AB, each part 16 symbols with no 4-gram in common with the other
    let part_a = "abcdefghabcdefgh";
    let part_b = "lkjihgfelkjihgfe";
    let tune = format!("{part_a}{part_b}");
    let text = format!(r#"{{"settings":{{"s1":{{"tune_id":"t1","meter":"","mode":"","abc":"","dance":"","contour":"{tune}"}}}}}}"#);
    // the window: the last 12 symbols of B, then the first 12 of A (its repeat)
    let window = format!("{}{}", &part_b[4..], &part_a[..12]);
    let p = Params::default();
    let mut plain = idx(&text, &[]);
    let lin = plain.query(window.as_bytes(), None, &p, None, false, 20);
    assert_eq!(lin.len(), 1);
    assert!(lin[0].score < 1.0);
    plain.set_circular(true);
    // asked again only once finished again
    assert!(plain.query(window.as_bytes(), None, &p, None, false, 20).is_empty());
    plain.finish(&[]);
    let lp = plain.query(window.as_bytes(), None, &p, None, false, 20);
    assert_eq!(lp[0].score, 1.0);
    // the same through the shortlist
    let sub = plain.subset_of(&["t1".to_string()]);
    assert_eq!(plain.query(window.as_bytes(), None, &p, Some(&sub), false, 20)[0].score, 1.0);
    // and off again: FolkFriend's answer
    plain.set_circular(false);
    plain.finish(&[]);
    assert_eq!(plain.query(window.as_bytes(), None, &p, None, false, 20), lin);
}

#[test]
fn the_loop_puts_the_grams_over_the_end_in_the_first_pass() {
    // one setting re-aligned: the n-gram pass decides. The query's grams (bcde, cdef, defg) are
    // all over the end of z1 ("...abcd" then "efgh..."); a2 holds none. Read once, z1 holds none
    // either: a tie at zero, which a2 wins by its id; read in a loop, z1 has all three.
    let text = r#"{"settings":{
      "z1":{"tune_id":"t1","meter":"","mode":"","abc":"","dance":"","contour":"efghijklabcd"},
      "a2":{"tune_id":"t2","meter":"","mode":"","abc":"","dance":"","contour":"ijijijijijijijijijijijij"}}}"#;
    let mut p = Params::default();
    p.num_repass = 1;
    p.extra = 0;
    p.min_query_length = 0;
    let q = b"bcdefg";
    let mut i = idx(text, &[]);
    let r = i.query(q, None, &p, None, false, 20);
    assert_eq!(r.len(), 1);
    assert_eq!(i.setting_id(r[0].setting), "a2");
    i.set_circular(true);
    i.finish(&[]);
    let r = i.query(q, None, &p, None, false, 20);
    assert_eq!(r.len(), 1);
    assert_eq!(i.setting_id(r[0].setting), "z1");
    assert_eq!(r[0].score, 1.0);
}
