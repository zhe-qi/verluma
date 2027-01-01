// v3 每组对应一个不可变构建。权限变化只更换本轮可见组和位置，不会驱逐其他组。
// 每个进程只服务一轮中的一个请求，任何异常都关闭写者，丢弃尚未提交的修改。
use super::{
    BATCH, DICT, Result, analyze, literal, open_directory, read_frame, reply, terms, valid_key,
};
use serde::Deserialize;
use serde_json::{Value as Json, json};
use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet, VecDeque},
    io::{BufRead, Write},
    path::Path,
    sync::Arc,
};
use tantivy::{
    DocAddress, DocId, DocSet, Index, IndexReader, IndexWriter, ReloadPolicy, Score, Searcher,
    SegmentReader, TERMINATED, TantivyDocument,
    collector::{FilterCollector, TopDocs},
    directory::DirectoryLock,
    doc,
    query::Bm25StatisticsProvider,
    schema::*,
    tokenizer::TextAnalyzer,
};
use uuid::Uuid;

const MAX_GROUPS: usize = 1 << 20;
const MAX_BLOCKS: u32 = 1 << 24;
const MAX_SLOTS: usize = 1 << 22;
const FRAME: usize = 8192;
const VIEWS: usize = 4;
const HIDDEN: u32 = u32::MAX;
const SLOT: &str = "group_slot";
const OFFSET: &str = "block_offset";
const LENGTH: &str = "tokens";
type Key = [u8; 32];

fn decode(raw: &str) -> Result<Key> {
    if !valid_key(raw) {
        return Err("构建键无效".into());
    }
    let mut key = [0; 32];
    for (i, byte) in key.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&raw[i * 2..i * 2 + 2], 16)?;
    }
    Ok(key)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    key: String,
    count: u32,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Command {
    Prepare {
        groups: usize,
        blocks: u32,
        reuse: Option<String>,
    },
    Groups {
        first: usize,
        items: Vec<Entry>,
    },
    Add {
        positions: Vec<u32>,
        documents: Vec<String>,
    },
    // 空结构体仍拒绝额外字段，单元变体会忽略消息中的其他成员。
    Warm {},
    Search {
        query: String,
        limit: usize,
    },
    Prune {
        groups: usize,
    },
    Keys {
        first: usize,
        keys: Vec<String>,
    },
    Commit {},
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Frame {
    version: u8,
    request_id: String,
    #[serde(flatten)]
    command: Command,
}

fn next(input: &mut impl BufRead, id: &str) -> Result<Command> {
    let Some(Frame {
        version: 3,
        request_id,
        command,
    }) = read_frame(input)?
    else {
        return Err("组检索中断".into());
    };
    if request_id != id {
        return Err("组检索编号不符".into());
    }
    Ok(command)
}

fn send(output: &mut impl Write, id: &str, mut data: Json) -> Result<()> {
    data["version"] = json!(3);
    data["requestId"] = json!(id);
    reply(output, data)
}

struct Fields {
    slot: Field,
    offset: Field,
    length: Field,
    key: Field,
    count: Field,
    body: Field,
}

#[derive(Default, Clone, Copy)]
struct Group {
    count: u32,
    tokens: u64,
}

// 槽号仅用于本地倒排过滤。每个构建首块保留构建键和块数，各块另存槽号、块序和词数。
// 重开时一次核对全部存活块。后续追加只更新这份目录，段合并不改变槽号。
#[derive(Default)]
struct Catalog {
    slots: HashMap<Key, u32>,
    groups: Vec<Group>,
    free: Vec<u32>,
    blocks: u64,
}

impl Catalog {
    fn load(searcher: &Searcher, fields: &Fields) -> Result<Self> {
        let mut catalog = Self::default();
        let mut observed = Vec::<(u32, u32)>::new();
        let mut offsets = HashSet::new();
        for (i, segment) in searcher.segment_readers().iter().enumerate() {
            let slots = segment.fast_fields().u64(SLOT)?;
            let ordinals = segment.fast_fields().u64(OFFSET)?;
            let lengths = segment.fast_fields().u64(LENGTH)?;
            for doc_id in segment.doc_ids_alive() {
                let slot = usize::try_from(slots.first(doc_id).ok_or("缺少构建槽")?)?;
                let offset = u32::try_from(ordinals.first(doc_id).ok_or("缺少块序")?)?;
                if slot >= MAX_SLOTS
                    || offset >= MAX_BLOCKS
                    || !offsets.insert((slot as u64) << 32 | u64::from(offset))
                {
                    return Err("块序重复或越界".into());
                }
                if slot >= catalog.groups.len() {
                    catalog.groups.resize(slot + 1, Group::default());
                    observed.resize(slot + 1, (0, 0));
                }
                let group = &mut catalog.groups[slot];
                let length = lengths.first(doc_id).ok_or("缺少词数")?;
                group.tokens = group.tokens.checked_add(length).ok_or("词数越界")?;
                observed[slot].0 += 1;
                observed[slot].1 = observed[slot].1.max(offset);
                if offset == 0 {
                    let row: TantivyDocument = searcher.doc(DocAddress::new(i as u32, doc_id))?;
                    let key: Key = row
                        .get_first(fields.key)
                        .and_then(|v| v.as_bytes())
                        .ok_or("缺少构建键")?
                        .try_into()?;
                    group.count = u32::try_from(
                        row.get_first(fields.count)
                            .and_then(|v| v.as_u64())
                            .ok_or("缺少块数")?,
                    )?;
                    if !(1..=MAX_BLOCKS).contains(&group.count)
                        || catalog.slots.insert(key, slot as u32).is_some()
                    {
                        return Err("构建键重复或块数越界".into());
                    }
                }
            }
        }
        for (slot, (count, max)) in observed.into_iter().enumerate() {
            if count != catalog.groups[slot].count || (count > 0 && max >= count) {
                return Err("索引缺块".into());
            }
            if count == 0 {
                catalog.free.push(slot as u32);
            }
        }
        catalog.blocks = searcher.num_docs();
        Ok(catalog)
    }

    fn reserve(&mut self, key: Key, count: u32) -> Result<(u32, bool)> {
        if count == 0 || count > MAX_BLOCKS {
            return Err("组内块数无效".into());
        }
        if let Some(&slot) = self.slots.get(&key) {
            if self.groups[slot as usize].count != count {
                return Err("同一构建的块数发生变化".into());
            }
            return Ok((slot, false));
        }
        let slot = if let Some(slot) = self.free.pop() {
            slot
        } else {
            if self.groups.len() >= MAX_SLOTS {
                return Err("已达构建容量".into());
            }
            self.groups.push(Group::default());
            (self.groups.len() - 1) as u32
        };
        self.slots.insert(key, slot);
        self.groups[slot as usize] = Group { count, tokens: 0 };
        self.blocks += u64::from(count);
        Ok((slot, true))
    }
}

// 遮蔽组在词项频率和候选收集两处都不可见，不能先截取全局前 K 再过滤。
// 掩码按持久槽指向本次清单中的连续起点，未列出的组或后续新增的槽均不可见。
struct View {
    starts: Vec<u32>,
    groups: usize,
    blocks: u32,
    tokens: u64,
}

impl View {
    fn visible(&self, slot: u64) -> bool {
        self.starts
            .get(slot as usize)
            .is_some_and(|&start| start != HIDDEN)
    }
}

struct Statistics<'a> {
    view: &'a View,
    searcher: &'a Searcher,
}
impl Bm25StatisticsProvider for Statistics<'_> {
    fn total_num_docs(&self) -> tantivy::Result<u64> {
        Ok(u64::from(self.view.blocks))
    }
    fn total_num_tokens(&self, _body: Field) -> tantivy::Result<u64> {
        Ok(self.view.tokens)
    }
    fn doc_freq(&self, term: &Term) -> tantivy::Result<u64> {
        let all = u64::from(self.view.blocks) == self.searcher.num_docs();
        let mut frequency = 0u64;
        for segment in self.searcher.segment_readers() {
            let inverted = segment.inverted_index(term.field())?;
            if all && !segment.has_deletes() {
                frequency += u64::from(inverted.doc_freq(term)?);
                continue;
            }
            let Some(mut postings) = inverted.read_postings(term, IndexRecordOption::Basic)? else {
                continue;
            };
            let slots = segment
                .fast_fields()
                .u64(SLOT)?
                .first_or_default_col(u64::MAX);
            let mut doc = postings.doc();
            while doc != TERMINATED {
                if !segment.is_deleted(doc) && self.view.visible(slots.get_val(doc)) {
                    frequency += 1;
                }
                doc = postings.advance();
            }
        }
        Ok(frequency)
    }
}

fn search(
    searcher: Searcher,
    view: Arc<View>,
    body: Field,
    query: &str,
    limit: usize,
) -> Result<Vec<Json>> {
    if view.tokens == 0 {
        return Ok(Vec::new());
    }
    let words = terms(&DICT, query);
    if words.is_empty() {
        return Ok(Vec::new());
    }
    let starts = view.clone();
    let top = TopDocs::with_limit(limit).tweak_score(move |segment: &SegmentReader| {
        let slots = segment
            .fast_fields()
            .u64(SLOT)
            .expect("已核对的槽列")
            .first_or_default_col(u64::MAX);
        let offsets = segment
            .fast_fields()
            .u64(OFFSET)
            .expect("已核对的块序列")
            .first_or_default_col(u64::MAX);
        let starts = starts.clone();
        move |doc: DocId, score: Score| {
            let start = starts.starts[slots.get_val(doc) as usize];
            (score, Reverse(u64::from(start) + offsets.get_val(doc)))
        }
    });
    let filter = view.clone();
    let collector =
        FilterCollector::new(SLOT.to_owned(), move |slot: u64| filter.visible(slot), top);
    let stats = Statistics {
        searcher: &searcher,
        view: &view,
    };
    let hits =
        searcher.search_with_statistics_provider(&literal(body, &words), &collector, &stats)?;
    let mut rows = Vec::with_capacity(hits.len());
    for ((score, Reverse(position)), _) in hits {
        if !score.is_finite() || score <= 0.0 || position >= u64::from(view.blocks) {
            return Err("构建命中越界".into());
        }
        rows.push(json!({"position":position,"score":score}));
    }
    Ok(rows)
}

struct Pending {
    key: Key,
    slot: u32,
    first: u32,
    count: u32,
}

struct Engine {
    writer: IndexWriter,
    reader: IndexReader,
    fields: Fields,
    analyzer: TextAnalyzer,
    catalog: Catalog,
    views: VecDeque<(String, Arc<View>)>,
    _lease: DirectoryLock,
}

impl Engine {
    fn open(path: &Path) -> Result<Self> {
        let (directory, lease) = open_directory(path)?;
        let mut schema = Schema::builder();
        let fields = Fields {
            slot: schema.add_u64_field(SLOT, FAST | INDEXED),
            offset: schema.add_u64_field(OFFSET, FAST),
            length: schema.add_u64_field(LENGTH, FAST),
            key: schema.add_bytes_field("group_key", STORED),
            count: schema.add_u64_field("block_count", STORED),
            body: schema.add_text_field(
                "body_v3",
                TextOptions::default().set_indexing_options(
                    TextFieldIndexing::default().set_index_option(IndexRecordOption::WithFreqs),
                ),
            ),
        };
        let index = Index::open_or_create(directory, schema.build())?;
        let writer = index.writer_with_num_threads(1, 20_000_000)?;
        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::Manual)
            .try_into()?;
        let catalog = Catalog::load(&reader.searcher(), &fields)?;
        let analyzer = index.tokenizer_for_field(fields.body)?;
        Ok(Self {
            writer,
            reader,
            fields,
            analyzer,
            catalog,
            views: VecDeque::new(),
            _lease: lease,
        })
    }

    fn commit(&mut self) -> Result<()> {
        self.writer.commit()?;
        self.reader.reload()?;
        if self.reader.searcher().num_docs() != self.catalog.blocks {
            return Err("提交后常驻块数不符".into());
        }
        Ok(())
    }

    fn add(&mut self, pending: &Pending, offset: u32, document: &str) -> Result<u64> {
        let (text, length) = analyze(&mut self.analyzer, document)?;
        let fields = &self.fields;
        let mut row = doc!(
            fields.slot=>u64::from(pending.slot),
            fields.offset=>u64::from(offset),
            fields.length=>length,
            fields.body=>text,
        );
        if offset == 0 {
            row.add_bytes(fields.key, &pending.key);
            row.add_u64(fields.count, u64::from(pending.count));
        }
        self.writer.add_document(row)?;
        self.catalog.groups[pending.slot as usize].tokens += length;
        Ok(length)
    }

    fn build(
        &mut self,
        id: &str,
        groups: usize,
        blocks: u32,
        input: &mut impl BufRead,
        output: &mut impl Write,
    ) -> Result<(Arc<View>, u32)> {
        let mut view = View {
            starts: Vec::new(),
            groups,
            blocks,
            tokens: 0,
        };
        let mut cursor = 0;
        let mut base = 0u32;
        let mut added = 0u32;
        while cursor < groups {
            let Command::Groups { first, items } = next(input, id)? else {
                return Err("缺少构建清单".into());
            };
            if first != cursor || items.is_empty() || items.len() > FRAME.min(groups - cursor) {
                return Err("构建清单错序或超长".into());
            }
            let mut positions = Vec::new();
            let mut missing = Vec::new();
            for item in items {
                let key = decode(&item.key)?;
                let (slot, new) = self.catalog.reserve(key, item.count)?;
                let index = slot as usize;
                if index >= view.starts.len() {
                    view.starts.resize(index + 1, HIDDEN);
                }
                if view.starts[index] != HIDDEN || item.count > blocks - base {
                    return Err("同一清单重复构建或超出总块数".into());
                }
                view.starts[index] = base;
                if new {
                    positions.push(cursor);
                    missing.push(Pending {
                        slot,
                        first: base,
                        key,
                        count: item.count,
                    });
                    added += item.count;
                } else {
                    view.tokens += self.catalog.groups[index].tokens;
                }
                base += item.count;
                cursor += 1;
            }
            send(output, id, json!({"op":"missing","positions":positions}))?;
            let mut pending = missing
                .iter()
                .flat_map(|p| (0..p.count).map(move |offset| (p, offset)))
                .peekable();
            while pending.peek().is_some() {
                let Command::Add {
                    positions,
                    documents,
                } = next(input, id)?
                else {
                    return Err("补建未完成".into());
                };
                let count = positions.len();
                if !(1..=BATCH).contains(&count) || count != documents.len() {
                    return Err("补建批次无效".into());
                }
                for (position, document) in positions.into_iter().zip(documents) {
                    let (p, offset) = pending.next().ok_or("补建过多")?;
                    if position != p.first + offset {
                        return Err("补建位置错误".into());
                    }
                    view.tokens += self.add(p, offset, &document)?;
                }
                send(output, id, json!({"op":"accepted","count":count}))?;
            }
        }
        if base != blocks {
            return Err("构建清单块数不符".into());
        }
        Ok((Arc::new(view), added))
    }

    fn prune(
        &mut self,
        id: &str,
        groups: usize,
        input: &mut impl BufRead,
        output: &mut impl Write,
    ) -> Result<()> {
        if groups > MAX_GROUPS {
            return Err("清理组数过多".into());
        }
        send(output, id, json!({"op":"started","cached":false}))?;
        let mut seen = HashSet::new();
        let mut removed = 0u64;
        while seen.len() < groups {
            let Command::Keys { first, keys } = next(input, id)? else {
                return Err("缺少清理清单".into());
            };
            let count = keys.len();
            if first != seen.len() || count == 0 || count > FRAME.min(groups - first) {
                return Err("清理批次无效".into());
            }
            for raw in keys {
                let key = decode(&raw)?;
                if !seen.insert(key) {
                    return Err("清理键重复".into());
                }
                if let Some(slot) = self.catalog.slots.remove(&key) {
                    self.writer
                        .delete_term(Term::from_field_u64(self.fields.slot, u64::from(slot)));
                    let group = std::mem::take(&mut self.catalog.groups[slot as usize]);
                    removed += u64::from(group.count);
                    self.catalog.free.push(slot);
                }
            }
            send(output, id, json!({"op":"accepted","count":count}))?;
        }
        if !matches!(next(input, id)?, Command::Commit {}) {
            return Err("缺少清理提交".into());
        }
        self.views.clear();
        if removed > 0 {
            self.catalog.blocks -= removed;
            self.commit()?;
        }
        send(output, id, json!({"op":"pruned","removed":removed}))
    }

    fn serve(mut self, mut input: impl BufRead, mut output: impl Write) -> Result<()> {
        while let Some(Frame {
            version,
            request_id: id,
            command,
        }) = read_frame(&mut input)?
        {
            if version != 3
                || id.len() != 36
                || Uuid::parse_str(&id).is_err()
                || self.views.iter().any(|(handle, _)| *handle == id)
            {
                return Err("协议版本或请求编号无效".into());
            }
            if let Command::Prune { groups } = command {
                self.prune(&id, groups, &mut input, &mut output)?;
                continue;
            }
            let Command::Prepare {
                groups,
                blocks,
                reuse,
            } = command
            else {
                return Err("缺少构建准备".into());
            };
            if groups > MAX_GROUPS || blocks > MAX_BLOCKS || groups > blocks as usize {
                return Err("构建容量超限".into());
            }
            send(
                &mut output,
                &id,
                json!({"op":"started","cached":reuse.is_some()}),
            )?;
            let (view, added) = if let Some(handle) = reuse {
                let i = self
                    .views
                    .iter()
                    .position(|(key, _)| *key == handle)
                    .ok_or("复用句柄无效")?;
                let (_, view) = self.views.remove(i).ok_or("复用范围已失效")?;
                if view.groups != groups || view.blocks != blocks {
                    return Err("复用范围不符".into());
                }
                (view, 0)
            } else {
                self.build(&id, groups, blocks, &mut input, &mut output)?
            };
            let finish = next(&mut input, &id)?;
            match &finish {
                Command::Warm {} => {}
                Command::Search { query, limit }
                    if !query.is_empty()
                        && query.encode_utf16().count() <= 4096
                        && (1..=128).contains(limit) => {}
                _ => return Err("提交命令无效".into()),
            }
            if added > 0 {
                self.commit()?;
            }
            let result = if let Command::Search { query, limit } = finish {
                let hits = search(
                    self.reader.searcher(),
                    view.clone(),
                    self.fields.body,
                    &query,
                    limit,
                )?;
                json!({"op":"hits","hits":hits,"added":added})
            } else {
                json!({"op":"warmed","added":added})
            };
            if self.views.len() == VIEWS {
                self.views.pop_front();
            }
            self.views.push_back((id.clone(), view));
            send(&mut output, &id, result)?;
        }
        Ok(())
    }
}

pub(super) fn run(path: &Path, input: impl BufRead, output: impl Write) -> Result<()> {
    Engine::open(path)?.serve(input, output)
}

#[cfg(test)]
mod tests {
    use super::super::tests::{BrokenPipe, input, key, private};
    use super::*;
    use tantivy::indexer::NoMergePolicy;

    fn id(n: usize) -> String {
        format!("cee38b47-4236-4cee-a9e8-{n:012x}")
    }

    fn message(n: usize, mut value: Json) -> Json {
        value["version"] = json!(3);
        value["requestId"] = json!(id(n));
        value
    }

    fn plan(
        n: usize,
        groups: &[(usize, &[&str])],
        new: &[usize],
        reuse: Option<usize>,
        query: Option<&str>,
    ) -> Vec<Json> {
        let blocks = groups.iter().map(|(_, docs)| docs.len()).sum::<usize>();
        let mut messages = vec![message(
            n,
            json!({"op":"prepare","groups":groups.len(),"blocks":blocks,"reuse":reuse.map(id)}),
        )];
        if reuse.is_none() {
            let mut base = 0;
            // 每组一帧，检查多帧的块序延续和缺失位置。
            for (i, (number, docs)) in groups.iter().enumerate() {
                messages.push(message(n,json!({"op":"groups","first":i,"items":[{"key":key(*number),"count":docs.len()}]})));
                if new.contains(number) {
                    let positions: Vec<_> = (base..base + docs.len()).collect();
                    messages.push(message(
                        n,
                        json!({"op":"add","positions":positions,"documents":docs}),
                    ));
                }
                base += docs.len();
            }
        }
        let final_op = match query {
            Some(q) => json!({"op":"search","query":q,"limit":5}),
            None => json!({"op":"warm"}),
        };
        messages.push(message(n, final_op));
        messages
    }

    fn prune(n: usize, ids: &[usize]) -> Vec<Json> {
        let mut messages = vec![message(n, json!({"op":"prune","groups":ids.len()}))];
        if !ids.is_empty() {
            let keys: Vec<_> = ids.iter().copied().map(key).collect();
            messages.push(message(n, json!({"op":"keys","first":0,"keys":keys})));
        }
        messages.push(message(n, json!({"op":"commit"})));
        messages
    }

    fn execute(engine: Engine, frames: &[Json]) -> Vec<Json> {
        let mut out = Vec::new();
        engine.serve(input(frames).as_slice(), &mut out).unwrap();
        serde_json::Deserializer::from_slice(&out)
            .into_iter()
            .map(|r| r.unwrap())
            .collect()
    }

    fn answer(rows: &[Json], n: usize) -> &Json {
        rows.iter()
            .rev()
            .find(|row| row["requestId"] == id(n))
            .unwrap()
    }

    #[test]
    fn alternating_views_match_clean_bm25_without_eviction() {
        let mixed = private();
        let clean = private();
        let a: &[&str] = &["览表\nalpha beta", "地铁\nbeta beta"];
        let hidden = format!("撤回\nprivateword {}", "alpha ".repeat(80));
        let b: &[&str] = &[&hidden];
        let c: &[&str] = &["附录\nalpha gamma"];
        let query = Some("alpha beta");
        let wanted = [(30, c), (10, a)];
        let expected = execute(
            Engine::open(clean.path()).unwrap(),
            &plan(1, &wanted, &[30, 10], None, query),
        );
        let mut frames = plan(1, &[(10, a)], &[10], None, None);
        frames.extend(plan(2, &[(20, b)], &[20], None, Some("privateword")));
        frames.extend(plan(3, &[(10, a)], &[], Some(1), Some("privateword")));
        frames.extend(plan(4, &wanted, &[30], None, query));
        frames.extend(plan(5, &[(20, b)], &[], Some(2), Some("privateword")));
        frames.extend(plan(6, &wanted, &[], Some(4), query));
        frames.extend(plan(7, &[], &[], None, query));
        let mut top = plan(8, &wanted, &[], Some(6), query);
        top.last_mut().unwrap()["limit"] = json!(1);
        frames.extend(top);
        let out = execute(Engine::open(mixed.path()).unwrap(), &frames);
        assert_eq!(
            answer(&out, 1),
            &message(1, json!({"op":"warmed","added":2}))
        );
        assert_eq!(answer(&out, 2)["hits"].as_array().unwrap().len(), 1);
        assert_eq!(answer(&out, 3)["hits"], json!([]));
        assert_eq!(answer(&out, 3)["added"], 0);
        assert_eq!(answer(&out, 4)["added"], 1);
        assert_eq!(answer(&out, 4)["hits"], answer(&expected, 1)["hits"]);
        assert_eq!(answer(&out, 5)["hits"], answer(&out, 2)["hits"]);
        assert_eq!(answer(&out, 6)["hits"], answer(&expected, 1)["hits"]);
        assert_eq!(answer(&out, 6)["added"], 0);
        assert_eq!(answer(&out, 7)["hits"], json!([]));
        assert_eq!(
            answer(&out, 8)["hits"],
            json!([answer(&expected, 1)["hits"][0]])
        );
        let engine = Engine::open(mixed.path()).unwrap();
        assert_eq!(engine.catalog.blocks, 4);
        assert_eq!(engine.catalog.slots.len(), 3);
        let before = std::fs::read(mixed.path().join("meta.json")).unwrap();
        let again = execute(engine, &plan(9, &wanted, &[], None, query));
        assert_eq!(answer(&again, 9)["hits"], answer(&expected, 1)["hits"]);
        assert_eq!(
            before,
            std::fs::read(mixed.path().join("meta.json")).unwrap()
        );
    }

    #[test]
    fn explicit_prune_invalidates_masks_and_preserves_clean_scores_on_reuse() {
        let dir = private();
        let clean = private();
        let a: &[&str] = &["甲\nalpha beta", "乙\nbeta"];
        let b: &[&str] = &["旧\nwithdrawn alpha alpha", "旧\nwithdrawn beta"];
        let c: &[&str] = &["新\nalpha delta"];
        let initial = plan(1, &[(1, a), (2, b)], &[1, 2], None, None);
        execute(Engine::open(dir.path()).unwrap(), &initial);
        let engine = Engine::open(dir.path()).unwrap();
        engine.writer.set_merge_policy(Box::new(NoMergePolicy));
        let previous = engine.reader.searcher();
        let body = engine.fields.body;
        let query = Some("alpha beta");
        let mut frames = plan(2, &[(1, a)], &[], None, query);
        frames.extend(prune(3, &[2, 99]));
        frames.extend(plan(4, &[(3, c), (1, a)], &[3], None, query));
        frames.extend(plan(5, &[(3, c), (1, a)], &[], Some(4), Some("withdrawn")));
        frames.extend(prune(6, &[2]));
        let out = execute(engine, &frames);
        assert_eq!(
            answer(&out, 3),
            &message(3, json!({"op":"pruned","removed":2}))
        );
        assert_eq!(answer(&out, 5)["hits"], json!([]));
        assert_eq!(answer(&out, 6)["removed"], 0);
        let old = previous
            .search(
                &literal(body, "withdrawn"),
                &TopDocs::with_limit(2).order_by_score(),
            )
            .unwrap();
        assert_eq!(old.len(), 2);
        let expected = execute(
            Engine::open(clean.path()).unwrap(),
            &plan(1, &[(3, c), (1, a)], &[1, 3], None, query),
        );
        assert_eq!(answer(&out, 4)["hits"], answer(&expected, 1)["hits"]);
        let engine = Engine::open(dir.path()).unwrap();
        assert_eq!(engine.catalog.groups.len(), 2);
        assert_eq!(engine.catalog.blocks, 3);
        assert_eq!(engine.reader.searcher().total_num_docs().unwrap(), 5);
        let mut stale = plan(7, &[(1, a)], &[], None, None);
        stale.extend(prune(8, &[1]));
        stale.extend(plan(9, &[(1, a)], &[], Some(7), query));
        assert!(
            engine
                .serve(input(&stale).as_slice(), std::io::sink())
                .is_err()
        );
        assert_eq!(Engine::open(dir.path()).unwrap().catalog.blocks, 1);
    }

    #[test]
    fn grouped_interruption_replay_and_invalid_manifests() {
        let dir = private();
        let a: &[&str] = &["\nfirst", "\nsecond"];
        let valid = plan(1, &[(1, a)], &[1], None, None);
        let raw = input(&valid);
        // 最终回执之前的断管必须区分是否已经提交。
        for count in [2, 3] {
            let engine = Engine::open(dir.path()).unwrap();
            assert!(engine.serve(raw.as_slice(), BrokenPipe(count)).is_err());
            assert_eq!(
                Engine::open(dir.path()).unwrap().catalog.blocks,
                if count == 2 { 0 } else { 2 }
            );
        }
        let mut wrong_order = plan(2, &[(2, a)], &[2], None, None);
        wrong_order[2]["positions"] = json!([1, 0]);
        let mut malformed = plan(2, &[(2, a)], &[2], None, None);
        malformed[1]["items"][0]["key"] = json!("A".repeat(64));
        let mut wrong_id = plan(2, &[(2, a)], &[2], None, None);
        wrong_id[2]["requestId"] = json!(id(4));
        let mut wrong_size = plan(2, &[(2, a)], &[2], None, None);
        wrong_size[0]["blocks"] = json!(3);
        let mut unknown = plan(2, &[(2, a)], &[2], None, None);
        unknown[1]["secret"] = json!("非法字段");
        let mut skipped = plan(2, &[(2, a)], &[2], None, None);
        skipped.remove(2);
        let mut early = prune(3, &[1]);
        early.pop();
        for messages in [
            wrong_order,
            malformed,
            wrong_id,
            wrong_size,
            unknown,
            skipped,
            early,
            plan(1, &[(1, &["\nother"])], &[], None, None),
            plan(1, &[(1, a), (1, a)], &[], None, None),
            plan(1, &[(1, a)], &[], Some(5), None),
            prune(1, &[1, 1]),
            vec![message(
                1,
                json!({"op":"prepare","groups":MAX_GROUPS+1,"blocks":MAX_GROUPS+1}),
            )],
            vec![message(
                1,
                json!({"op":"prepare","groups":2,"blocks":MAX_BLOCKS+1}),
            )],
        ] {
            let engine = Engine::open(dir.path()).unwrap();
            assert!(
                engine
                    .serve(input(&messages).as_slice(), std::io::sink())
                    .is_err()
            );
            let recovered = Engine::open(dir.path()).unwrap();
            assert_eq!(recovered.catalog.blocks, 2);
            assert!(
                recovered
                    .catalog
                    .slots
                    .contains_key(&decode(&key(1)).unwrap())
            );
        }
    }

    #[test]
    fn grouped_wire_rejects_unknown_duplicate_or_unexpected_fields() {
        for op in ["warm", "commit", "search", "prepare", "prune"] {
            let mut msg = message(1, json!({"op":op,"extra":true}));
            if op == "search" {
                msg["query"] = json!("alpha");
                msg["limit"] = json!(1);
            }
            if op == "prune" || op == "prepare" {
                msg["groups"] = json!(0);
            }
            if op == "prepare" {
                msg["blocks"] = json!(0);
            }
            assert!(serde_json::from_value::<Frame>(msg).is_err(), "{op}");
        }
        let duplicate = r#"{"op":"warm","op":"warm","version":3,"requestId":"x"}"#;
        assert!(serde_json::from_str::<Frame>(duplicate).is_err());
    }
}
