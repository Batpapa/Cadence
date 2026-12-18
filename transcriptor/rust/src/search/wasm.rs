// The index search as the recognition worker calls it — the calls of FolkFriendWASM it used
// (load_index_from_json_obj, set_source_order, set_num_repass, set_min_query_length,
// run_transcription_query, settings_from_tune_id, aliases_from_tune_id, and the shortlist
// it built a second instance for), answering the same JSON.

use super::{json, Index, Params, OUTPUT_SHOWN};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct TuneSearch {
    index: Index,
    params: Params,
    source_order: Vec<String>,
}

impl Default for TuneSearch {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl TuneSearch {
    #[wasm_bindgen(constructor)]
    pub fn new() -> TuneSearch {
        TuneSearch { index: Index::new(), params: Params::default(), source_order: Vec::new() }
    }

    /// Settings re-aligned after the n-gram pass, in the written key (default 4000).
    pub fn set_num_repass(&mut self, n: usize) {
        self.params.num_repass = n;
    }
    /// Transposed (setting, key) pairs re-aligned besides (default 1000).
    pub fn set_extra(&mut self, n: usize) {
        self.params.extra = n;
    }
    /// Queries shorter than this many symbols find nothing (default 20).
    pub fn set_min_query_length(&mut self, n: usize) {
        self.params.min_query_length = n;
    }
    /// Settings read in a loop, from their end back to their start (default off: FolkFriend's
    /// search). Set before `finish` (after it, `finish` again).
    pub fn set_circular(&mut self, on: bool) {
        self.index.set_circular(on);
    }
    /// The sources that win ties among equal scores, first first.
    pub fn set_source_order(&mut self, order: Vec<String>) {
        self.index.set_source_order(&order);
        self.source_order = order;
    }

    /// Adds an index (JSON text, FolkFriend's format). Call `finish` once every index is in.
    /// Returns the settings read, -1 when the text is not JSON.
    pub fn add_index_json(&mut self, text: &str) -> i32 {
        match json::load(&mut self.index, text.as_bytes()) {
            Ok(n) => n as i32,
            Err(_) => -1,
        }
    }

    /// One setting at a time (the other way in).
    #[allow(clippy::too_many_arguments)]
    pub fn add_setting(&mut self, id: String, tune_id: String, meter: String, mode: String, abc: String, dance: String, contour: String, source: Option<String>) {
        self.index.add(super::SettingIn { id, tune_id, meter, mode, abc, dance, contour, source });
    }
    pub fn set_aliases(&mut self, tune_id: &str, names: Vec<String>) {
        self.index.set_aliases(tune_id, names);
    }

    /// Ranks and inverted grams: the index is ready to be asked.
    pub fn finish(&mut self) {
        let order = self.source_order.clone();
        self.index.finish(&order);
    }

    pub fn len(&self) -> usize {
        self.index.len()
    }
    pub fn is_empty(&self) -> bool {
        self.index.is_empty()
    }

    pub fn has_tune(&self, tune_id: &str) -> bool {
        self.index.has_tune(tune_id)
    }

    /// run_transcription_query's JSON: the first 20 tunes.
    pub fn query(&self, contour: &str) -> String {
        let recs = self.index.query(contour.as_bytes(), None, &self.params, None, !self.source_order.is_empty(), OUTPUT_SHOWN);
        json::records(&self.index, &recs)
    }

    /// The same, the first `limit` tunes (at most 100).
    pub fn query_n(&self, contour: &str, limit: usize) -> String {
        let recs = self.index.query(contour.as_bytes(), None, &self.params, None, !self.source_order.is_empty(), limit);
        json::records(&self.index, &recs)
    }

    /// Weighted query (research): one weight per contour symbol, 1.0 = FolkFriend's score.
    pub fn query_weighted(&self, contour: &str, weights: &[f32]) -> String {
        let w: Vec<i32> = weights.iter().map(|&x| (x * super::nw::WEIGHT_ONE as f32).round() as i32).collect();
        if w.len() != contour.len() {
            return "[]".to_string();
        }
        let recs = self.index.query(contour.as_bytes(), Some(&w), &self.params, None, !self.source_order.is_empty(), OUTPUT_SHOWN);
        json::records(&self.index, &recs)
    }

    /// The query against these tunes alone (TuneQuery.shortlist's mini index: no source
    /// order), the first 20 tunes; unknown tunes left out.
    pub fn shortlist(&self, contour: &str, tune_ids: Vec<String>) -> String {
        let subset = self.index.subset_of(&tune_ids);
        if subset.is_empty() {
            return "[]".to_string();
        }
        let recs = self.index.query(contour.as_bytes(), None, &self.params, Some(&subset), false, OUTPUT_SHOWN);
        json::records(&self.index, &recs)
    }

    /// settings_from_tune_id's JSON; [] for a tune the index does not hold.
    pub fn settings_of(&self, tune_id: &str) -> String {
        json::settings(&self.index, tune_id)
    }

    /// aliases_from_tune_id's JSON.
    pub fn aliases_of(&self, tune_id: &str) -> String {
        json::aliases(&self.index, tune_id)
    }

    /// FolkFriend's contour_to_abc; undefined where it panicked (no note, a foreign character).
    pub fn contour_to_abc(&self, contour: &str) -> Option<String> {
        super::abc::contour_to_abc(contour)
    }
}
