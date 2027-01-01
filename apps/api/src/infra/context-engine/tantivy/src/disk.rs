// v2 常驻磁盘检索。宿主逐次传入当前获准的不可变键全集，只有完整一轮才能提交。
// 所有错误由进程入口统一脱敏并关闭进程，不能在同一写者上继续未完成的事务。
use super::{literal, terms};
use jieba_rs::Jieba;
use serde::Deserialize;
use serde_json::{Value as Json, json};
use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet},
    fs,
    io::{self, BufRead, Read, Write},
    path::Path,
    sync::{Arc, LazyLock},
};
use tantivy::{
    Directory, DocAddress, DocId, Index, IndexReader, IndexWriter, ReloadPolicy, Score, Searcher,
    SegmentReader, TantivyDocument,
    collector::TopDocs,
    directory::{DirectoryLock, Lock, MmapDirectory},
    doc,
    query::Bm25StatisticsProvider,
    schema::*,
    tokenizer::TextAnalyzer,
};
use uuid::Uuid;

#[path = "groups.rs"]
mod groups;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const MAX_LINE: usize = 8 * 1024 * 1024;
const MAX_DOC: usize = 1024 * 1024;
const MAX_KEYS: usize = 65_536;
const BATCH: usize = 128;
static DICT: LazyLock<Jieba> = LazyLock::new(Jieba::new);

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Prepare {
        version: u8,
        request_id: String,
        keys: Vec<String>,
    },
    Add {
        version: u8,
        request_id: String,
        positions: Vec<usize>,
        documents: Vec<String>,
    },
    Search {
        version: u8,
        request_id: String,
        query: String,
        limit: usize,
    },
}

fn read(input: &mut impl BufRead) -> Result<Option<Request>> {
    read_frame(input)
}

fn read_frame<T: serde::de::DeserializeOwned>(input: &mut impl BufRead) -> Result<Option<T>> {
    let mut line = Vec::new();
    let n = input
        .take((MAX_LINE + 1) as u64)
        .read_until(b'\n', &mut line)?;
    if n == 0 {
        return Ok(None);
    }
    if n > MAX_LINE || line.last() != Some(&b'\n') {
        return Err("行超长或被截断".into());
    }
    Ok(Some(serde_json::from_slice(&line)?))
}

fn reply(output: &mut impl Write, message: Json) -> Result<()> {
    serde_json::to_writer(&mut *output, &message)?;
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}

fn valid_key(key: &str) -> bool {
    key.len() == 64
        && key
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Clone, Copy)]
struct Fields {
    key: Field,
    body: Field,
    length: Field,
}

struct Snapshot {
    searcher: Searcher,
    addresses: HashMap<String, DocAddress>,
    tokens: u64,
}

// 默认 BM25 的 max_doc、词数和词项文档频率均可能包含逻辑删除。总数与长度只在
// 载入提交快照时计算，查询时仅对仍带删除位图的段核对该词项的存活文档频率。
impl Bm25StatisticsProvider for Snapshot {
    fn total_num_docs(&self) -> tantivy::Result<u64> {
        Ok(self.searcher.num_docs())
    }

    fn total_num_tokens(&self, _body: Field) -> tantivy::Result<u64> {
        Ok(self.tokens)
    }

    fn doc_freq(&self, term: &Term) -> tantivy::Result<u64> {
        let mut total = 0;
        for segment in self.searcher.segment_readers() {
            let inverted = segment.inverted_index(term.field())?;
            let count = if let Some(alive) = segment.alive_bitset() {
                inverted
                    .read_postings(term, IndexRecordOption::Basic)?
                    .map_or(0, |p| p.doc_freq_given_deletes(alive))
            } else {
                inverted.doc_freq(term)?
            };
            total += u64::from(count);
        }
        Ok(total)
    }
}

impl Snapshot {
    fn load(searcher: Searcher, fields: Fields) -> Result<Self> {
        if searcher.num_docs() > MAX_KEYS as u64 {
            return Err("索引容量异常".into());
        }
        let mut addresses = HashMap::with_capacity(searcher.num_docs() as usize);
        let mut tokens = 0u64;
        for (ordinal, segment) in searcher.segment_readers().iter().enumerate() {
            for id in segment.doc_ids_alive() {
                let address = DocAddress::new(ordinal as u32, id);
                let record: TantivyDocument = searcher.doc(address)?;
                let key = record
                    .get_first(fields.key)
                    .and_then(|v| v.as_str())
                    .ok_or("缺少键")?;
                let length = record
                    .get_first(fields.length)
                    .and_then(|v| v.as_u64())
                    .ok_or("缺少长度")?;
                tokens = tokens.checked_add(length).ok_or("词数越界")?;
                if !valid_key(key) || addresses.insert(key.to_owned(), address).is_some() {
                    return Err("索引键无效或重复".into());
                }
            }
        }
        Ok(Self {
            searcher,
            addresses,
            tokens,
        })
    }

    fn hits(&self, body: Field, keys: &[String], query: &str, limit: usize) -> Result<Vec<Json>> {
        if keys.len() != self.addresses.len() {
            return Err("提交后文档数不符".into());
        }
        // 使用本轮位置打破同分，不能以历史段序或文档地址决定边界上的候选。
        let segments = self.searcher.segment_readers();
        let mut rows: Vec<_> = segments
            .iter()
            .map(|s| vec![usize::MAX; s.max_doc() as usize])
            .collect();
        for (position, key) in keys.iter().enumerate() {
            let address = self.addresses.get(key).ok_or("提交后文档不符")?;
            rows[address.segment_ord as usize][address.doc_id as usize] = position;
        }
        if self.tokens == 0 {
            return Ok(Vec::new());
        }
        let text = terms(&DICT, query);
        if text.is_empty() {
            return Ok(Vec::new());
        }
        let positions: HashMap<_, _> = segments
            .iter()
            .zip(rows)
            .map(|(segment, row)| (segment.segment_id(), Arc::new(row)))
            .collect();
        let collector = TopDocs::with_limit(limit).tweak_score(move |segment: &SegmentReader| {
            let row = positions[&segment.segment_id()].clone();
            move |id: DocId, score: Score| (score, Reverse(row[id as usize]))
        });
        let hits = self.searcher.search_with_statistics_provider(
            &literal(body, &text),
            &collector,
            self,
        )?;
        let mut result = Vec::with_capacity(hits.len());
        for ((score, Reverse(position)), address) in hits {
            if !score.is_finite()
                || score <= 0.0
                || keys.get(position).and_then(|key| self.addresses.get(key)) != Some(&address)
            {
                return Err("命中不在本轮集合内".into());
            }
            result.push(json!({"position":position,"score":score}));
        }
        Ok(result)
    }
}

struct Engine {
    writer: IndexWriter,
    reader: IndexReader,
    snapshot: Snapshot,
    analyzer: TextAnalyzer,
    fields: Fields,
    // 先锁目录再创建索引，直到写者与读取快照全部释放后才允许下一进程进入。
    _lease: DirectoryLock,
}

fn open_directory(path: &Path) -> Result<(MmapDirectory, DirectoryLock)> {
    let metadata = fs::symlink_metadata(path)?;
    if !path.is_absolute() || !metadata.is_dir() {
        return Err("需要专用绝对目录".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o777 != 0o700 {
            return Err("需要私有索引目录".into());
        }
    }
    let directory = MmapDirectory::open(path)?;
    let lock = Lock {
        filepath: ".verluma-index.lock".into(),
        is_blocking: false,
    };
    for entry in fs::read_dir(path)? {
        if !entry?.file_type()?.is_file() {
            return Err("目录包含非普通文件".into());
        }
    }
    let lease = directory.acquire_lock(&lock)?;
    if !Index::exists(&directory)? && fs::read_dir(path)?.count() != 1 {
        return Err("不在非空目录创建索引".into());
    }
    Ok((directory, lease))
}

fn analyze(analyzer: &mut TextAnalyzer, document: &str) -> Result<(String, u64)> {
    if document.len() > MAX_DOC
        || document
            .split_once('\n')
            .is_none_or(|(_, body)| body.is_empty())
    {
        return Err("片段长度或分隔符无效".into());
    }
    let text = terms(&DICT, document);
    // 与索引使用相同的分析器，计入实际保留的词数，避免直接数空格或读取有损的 fieldnorm。
    let mut length = 0u64;
    analyzer.token_stream(&text).process(&mut |_| length += 1);
    Ok((text, length))
}

impl Engine {
    fn open(path: &Path) -> Result<Self> {
        let (directory, lease) = open_directory(path)?;
        let mut schema = Schema::builder();
        let fields = Fields {
            key: schema.add_text_field("key", STRING | STORED),
            // 不保存原文或词序，仅建立词频倒排。
            body: schema.add_text_field(
                "body_v2",
                TextOptions::default().set_indexing_options(
                    TextFieldIndexing::default().set_index_option(IndexRecordOption::WithFreqs),
                ),
            ),
            length: schema.add_u64_field("length", STORED),
        };
        let index = Index::open_or_create(directory, schema.build())?;
        let writer = index.writer_with_num_threads(1, 20_000_000)?;
        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::Manual)
            .try_into()?;
        let snapshot = Snapshot::load(reader.searcher(), fields)?;
        let analyzer = index.tokenizer_for_field(fields.body)?;
        Ok(Self {
            writer,
            reader,
            snapshot,
            analyzer,
            fields,
            _lease: lease,
        })
    }

    fn stage(&self, keys: &[String]) -> Result<(Vec<usize>, usize)> {
        if keys.len() > MAX_KEYS {
            return Err("键数超限".into());
        }
        let mut requested = HashSet::with_capacity(keys.len());
        let mut missing = Vec::new();
        for (i, key) in keys.iter().enumerate() {
            if !valid_key(key) || !requested.insert(key) {
                return Err("键无效或重复".into());
            }
            if !self.snapshot.addresses.contains_key(key) {
                missing.push(i);
            }
        }
        let existing = &self.snapshot.addresses;
        let removed = existing.len() - (keys.len() - missing.len());
        if removed > 0 && removed == existing.len() {
            self.writer.delete_all_documents()?;
        } else if removed > 0 {
            for key in existing.keys().filter(|k| !requested.contains(k)) {
                self.writer
                    .delete_term(Term::from_field_text(self.fields.key, key));
            }
        }
        Ok((missing, removed))
    }

    fn add(&mut self, key: &str, document: &str) -> Result<()> {
        let (text, length) = analyze(&mut self.analyzer, document)?;
        self.writer.add_document(
            doc!(self.fields.key => key, self.fields.body => text, self.fields.length => length),
        )?;
        Ok(())
    }

    fn serve(mut self, mut input: impl BufRead, mut output: impl Write) -> Result<()> {
        while let Some(message) = read(&mut input)? {
            let Request::Prepare {
                version: 2,
                request_id,
                keys,
            } = message
            else {
                return Err("缺少准备请求".into());
            };
            if request_id.len() != 36 || Uuid::parse_str(&request_id).is_err() {
                return Err("请求编号无效".into());
            }
            let (missing, removed) = self.stage(&keys)?;
            reply(
                &mut output,
                json!({"version":2,"requestId":request_id,"op":"missing","positions":missing,"removed":removed}),
            )?;
            let mut pending = missing.as_slice();
            while !pending.is_empty() {
                let Some(Request::Add {
                    version: 2,
                    request_id: id,
                    positions,
                    documents,
                }) = read(&mut input)?
                else {
                    return Err("补充未完成".into());
                };
                let count = positions.len();
                if id != request_id
                    || !(1..=BATCH).contains(&count)
                    || count != documents.len()
                    || !pending.starts_with(&positions)
                {
                    return Err("批次错序或长度无效".into());
                }
                for (position, document) in positions.into_iter().zip(documents) {
                    self.add(&keys[position], &document)?;
                }
                pending = &pending[count..];
                reply(
                    &mut output,
                    json!({"version":2,"requestId":request_id,"op":"accepted","count":count}),
                )?;
            }
            let Some(Request::Search {
                version: 2,
                request_id: id,
                query,
                limit,
            }) = read(&mut input)?
            else {
                return Err("缺少搜索请求".into());
            };
            if id != request_id
                || query.is_empty()
                || query.encode_utf16().count() > 4096
                || !(1..=128).contains(&limit)
            {
                return Err("搜索参数无效".into());
            }
            if removed > 0 || !missing.is_empty() {
                self.writer.commit()?;
                self.reader.reload()?;
                self.snapshot = Snapshot::load(self.reader.searcher(), self.fields)?;
            }
            let hits = self.snapshot.hits(self.fields.body, &keys, &query, limit)?;
            reply(
                &mut output,
                json!({"version":2,"requestId":request_id,"op":"hits","hits":hits}),
            )?;
        }
        Ok(())
    }
}

pub(super) fn run() -> Result<()> {
    let mut args = std::env::args_os().skip(2);
    let path = args.next().ok_or("缺少索引目录")?;
    if args.next().is_some() {
        return Err("参数过多".into());
    }
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--index-v3")
    {
        return groups::run(Path::new(&path), io::stdin().lock(), io::stdout().lock());
    }
    Engine::open(Path::new(&path))?.serve(io::stdin().lock(), io::stdout().lock())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tantivy::indexer::NoMergePolicy;
    use tempfile::{TempDir, tempdir};

    const ID: &str = "c0367ea1-b12c-4e34-bd7e-39812fa53da4";

    pub(super) fn private() -> TempDir {
        let dir = tempdir().unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        }
        dir
    }

    pub(super) fn key(n: usize) -> String {
        format!("{n:064x}")
    }

    fn prepare(ids: &[usize]) -> Json {
        let keys: Vec<_> = ids.iter().copied().map(key).collect();
        json!({"op":"prepare","version":2,"requestId":ID,"keys":keys})
    }

    fn add(positions: &[usize], documents: &[&str]) -> Json {
        json!({"op":"add","version":2,"requestId":ID,"positions":positions,"documents":documents})
    }

    fn search(q: &str, limit: usize) -> Json {
        json!({"op":"search","version":2,"requestId":ID,"query":q,"limit":limit})
    }

    pub(super) fn input(messages: &[Json]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for message in messages {
            reply(&mut bytes, message.clone()).unwrap();
        }
        bytes
    }

    fn exchange(engine: Engine, messages: &[Json]) -> Vec<Json> {
        let mut out = Vec::new();
        engine.serve(input(messages).as_slice(), &mut out).unwrap();
        serde_json::Deserializer::from_slice(&out)
            .into_iter()
            .map(|r| r.unwrap())
            .collect()
    }

    fn run(path: &Path, messages: &[Json]) -> Vec<Json> {
        exchange(Engine::open(path).unwrap(), messages)
    }

    #[test]
    fn persistent_reorder_ties_no_recommit_and_clear() {
        let dir = private();
        let path = dir.path();
        let document = "标题\n重开并核对 alpha";
        let answers = run(
            path,
            &[
                prepare(&[1, 2, 3]),
                add(&[0, 1], &[document, document]),
                add(&[2], &["\n   "]),
                search("alpha", 1),
                prepare(&[3, 2, 1]),
                search("alpha", 2),
            ],
        );
        assert_eq!(answers.len(), 6);
        assert_eq!(
            answers[0],
            json!({"version":2,"requestId":ID,"op":"missing","positions":[0,1,2],"removed":0})
        );
        assert_eq!(
            answers[1],
            json!({"version":2,"requestId":ID,"op":"accepted","count":2})
        );
        assert_eq!(answers[2]["count"], 1);
        let score = answers[3]["hits"][0]["score"].as_f64().unwrap();
        assert!(score > 0.0 && score.is_finite());
        assert_eq!(
            answers[3],
            json!({"version":2,"requestId":ID,"op":"hits","hits":[{"position":0,"score":score}]})
        );
        assert_eq!(answers[4]["positions"], json!([]));
        assert_eq!(
            answers[5]["hits"],
            json!([{"position":1,"score":score},{"position":2,"score":score}])
        );
        let meta = path.join("meta.json");
        let before = fs::read(&meta).unwrap();
        let responses = run(
            path,
            &[
                prepare(&[2, 3, 1]),
                search("alpha", 1),
                prepare(&[1, 2, 3]),
                search("! * ? :", 128),
            ],
        );
        assert_eq!(responses[0]["positions"], json!([]));
        assert_eq!(responses[1]["hits"][0]["position"], 0);
        assert_eq!(responses[3]["hits"], json!([]));
        assert_eq!(fs::read(meta).unwrap(), before);
        let cleared = run(path, &[prepare(&[]), search("alpha", 5)]);
        assert_eq!(cleared[0]["removed"], 3);
        assert_eq!(cleared[1]["hits"], json!([]));
        assert_eq!(Engine::open(path).unwrap().snapshot.searcher.num_docs(), 0);
    }

    #[test]
    fn live_bm25_equals_clean_build_even_when_old_searcher_survives() {
        let old = private();
        let clean = private();
        let a = "图册\nalpha beta beta";
        let b = "讲解\nalpha gamma";
        let c = "登记\nbeta gamma";
        let obsolete = format!("旧版\nwithdrawn {} {}", "alpha ".repeat(75), "x".repeat(90));
        let query = "alpha beta gamma";
        run(
            old.path(),
            &[
                prepare(&[1, 2, 3]),
                add(&[0, 1, 2], &[a, b, &obsolete]),
                search(query, 3),
            ],
        );
        let engine = Engine::open(old.path()).unwrap();
        // 强制保留带删除位图的段，让默认统计与存活统计的差异可重复观测。
        engine.writer.set_merge_policy(Box::new(NoMergePolicy));
        let previous = engine.reader.searcher();
        let body = engine.fields.body;
        let update = exchange(
            engine,
            &[
                prepare(&[2, 4, 1]),
                add(&[1], &[c]),
                search(query, 3),
                prepare(&[2, 4, 1]),
                search("withdrawn", 3),
            ],
        );
        assert_eq!(update[0]["removed"], 1);
        assert_eq!(update[0]["positions"], json!([1]));
        assert_eq!(update[4]["hits"], json!([]));
        let original = previous
            .search(
                &literal(body, "withdrawn"),
                &TopDocs::with_limit(1).order_by_score(),
            )
            .unwrap();
        assert_eq!(original.len(), 1);
        let expected = run(
            clean.path(),
            &[
                prepare(&[2, 4, 1]),
                add(&[0, 1, 2], &[b, c, a]),
                search(query, 3),
            ],
        );
        assert_eq!(update[2], expected[2]);
        let engine = Engine::open(old.path()).unwrap();
        let active = &engine.snapshot;
        let term = Term::from_field_text(body, "alpha");
        assert_eq!(active.total_num_docs().unwrap(), 3);
        assert_eq!(active.searcher.total_num_docs().unwrap(), 4);
        assert_eq!(active.doc_freq(&term).unwrap(), 2);
        assert_eq!(active.searcher.doc_freq(&term).unwrap(), 3);
        let fresh = Engine::open(clean.path()).unwrap();
        assert_eq!(
            active.tokens,
            fresh.snapshot.searcher.total_num_tokens(body).unwrap()
        );
        assert!(active.tokens < active.searcher.total_num_tokens(body).unwrap());
        let q = literal(body, query);
        let collector = TopDocs::with_limit(3).order_by_score();
        let scores = |s: &Searcher| {
            s.search(&q, &collector)
                .unwrap()
                .into_iter()
                .map(|(score, _)| score)
                .collect::<Vec<_>>()
        };
        let baseline = scores(&fresh.snapshot.searcher);
        assert_ne!(scores(&active.searcher), baseline);
        let reopened = exchange(engine, &[prepare(&[2, 4, 1]), search(query, 3)]);
        assert_eq!(reopened[1], expected[2]);
        for (i, score) in baseline.iter().enumerate() {
            assert_eq!(
                reopened[1]["hits"][i]["score"].as_f64().unwrap() as f32,
                *score
            );
        }
    }

    #[test]
    fn one_directory_one_writer_and_private_directory_required() {
        let dir = private();
        let path = dir.path();
        let engine = Engine::open(path).unwrap();
        assert!(Engine::open(path).is_err());
        drop(engine);
        assert!(Engine::open(path).is_ok());
        assert!(Engine::open(Path::new(".")).is_err());
        let other = private();
        fs::write(other.path().join("foreign"), b"sample").unwrap();
        assert!(Engine::open(other.path()).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::{PermissionsExt, symlink};
            let link = other.path().join("link");
            symlink(path, &link).unwrap();
            assert!(Engine::open(&link).is_err());
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
            assert!(Engine::open(path).is_err());
        }
    }

    #[test]
    fn interrupted_or_invalid_round_cannot_publish_partial_changes() {
        let dir = private();
        let path = dir.path();
        run(
            path,
            &[
                prepare(&[1, 2]),
                add(&[0, 1], &["\nfirst", "\nsecond"]),
                search("first", 1),
            ],
        );
        let before = fs::read(path.join("meta.json")).unwrap();
        let mut wrong_id = search("third", 1);
        wrong_id["requestId"] = json!("211666df-bfb5-4057-887c-68b576e4fd35");
        let mut wrong_add = add(&[0], &["\nthird"]);
        wrong_add["requestId"] = wrong_id["requestId"].clone();
        let mut malformed = prepare(&[]);
        malformed["requestId"] = json!("不是编号");
        for commands in [
            vec![search("first", 1)],
            vec![malformed],
            vec![prepare(&[1, 1])],
            vec![prepare(&[])],
            vec![prepare(&[1, 3]), prepare(&[1, 2])],
            vec![prepare(&[3]), wrong_add],
            vec![prepare(&[3]), add(&[0], &["\nthird"])],
            vec![prepare(&[1, 3]), add(&[1], &["\nthird"]), wrong_id],
            vec![prepare(&[1, 2]), add(&[0], &["\nthird"])],
            vec![
                prepare(&[1, 3, 4]),
                add(&[1], &["\nthird"]),
                search("third", 1),
            ],
            vec![prepare(&[1, 3, 4]), add(&[2, 1], &["\nthird", "\nfourth"])],
            vec![prepare(&[1, 3, 4]), add(&[1, 1], &["\nthird", "\nfourth"])],
            vec![prepare(&[1, 3]), add(&[], &[])],
            vec![prepare(&[1, 3]), add(&[1], &[])],
            vec![prepare(&[1, 3]), add(&[1], &["无分隔符"])],
            vec![prepare(&[1, 3]), add(&[1], &["标题\n"])],
            vec![
                prepare(&[1, 3]),
                add(&[1], &[&format!("\n{}", "x".repeat(MAX_DOC))]),
            ],
            vec![
                prepare(&(10..139).collect::<Vec<_>>()),
                add(&(0..129).collect::<Vec<_>>(), &["\nthird"; 129]),
            ],
            vec![prepare(&[]), search("", 1)],
            vec![prepare(&[]), search("third", 0)],
            vec![prepare(&[]), search("third", 129)],
            vec![prepare(&[]), search(&"📚".repeat(2049), 1)],
        ] {
            let engine = Engine::open(path).unwrap();
            assert!(
                engine
                    .serve(input(&commands).as_slice(), io::sink())
                    .is_err()
            );
            assert_eq!(fs::read(path.join("meta.json")).unwrap(), before);
        }
        let recovered = run(path, &[prepare(&[1, 2]), search("first", 1)]);
        assert_eq!(recovered[0]["positions"], json!([]));
        assert_eq!(recovered[0]["removed"], 0);
        assert_eq!(recovered[1]["hits"][0]["position"], 0);
    }

    // 在完整写出指定条数后断管，分别模拟补录回执丢失和提交后丢失最终结果。
    pub(super) struct BrokenPipe(pub(super) usize);
    impl Write for BrokenPipe {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if self.0 == 0 {
                return Err(io::ErrorKind::BrokenPipe.into());
            }
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            self.0 -= 1;
            Ok(())
        }
    }

    #[test]
    fn lost_reply_reopens_at_the_commit_boundary() {
        let dir = private();
        let path = dir.path();
        let batch = input(&[
            prepare(&[7]),
            add(&[0], &["\nretained"]),
            search("retained", 1),
        ]);
        for count in [1, 2] {
            assert!(
                Engine::open(path)
                    .unwrap()
                    .serve(batch.as_slice(), BrokenPipe(count))
                    .is_err()
            );
            let probe = Engine::open(path).unwrap();
            assert_eq!(probe.snapshot.searcher.num_docs(), (count - 1) as u64);
        }
        let replay = run(path, &[prepare(&[7]), search("retained", 1)]);
        assert_eq!(replay[0]["positions"], json!([]));
        assert_eq!(replay[1]["hits"][0]["position"], 0);
    }

    #[test]
    fn bounded_utf8_ndjson_and_exact_schema() {
        let valid = input(&[prepare(&[])]);
        let mut bytes = valid[..valid.len() - 1].to_vec();
        assert!(read(&mut bytes.as_slice()).is_err());
        bytes.resize(MAX_LINE - 1, b' ');
        bytes.push(b'\n');
        assert!(read(&mut bytes.as_slice()).unwrap().is_some());
        bytes.insert(MAX_LINE - 1, b' ');
        assert!(read(&mut bytes.as_slice()).is_err());
        for line in [
            &b"\xff\n"[..],b"\n",b"{\"op\":\"prepare\",\"version\":2,\"version\":2,\"requestId\":\"a\",\"keys\":[]}\n",
            b"{\"op\":\"prepare\",\"version\":2,\"requestId\":\"a\",\"keys\":[],\"title\":\"title\"}\n",
            b"{\"op\":\"prepare\",\"version\":\"2\",\"requestId\":\"a\",\"keys\":[]}\n",
            b"{\"op\":\"search\",\"version\":2,\"requestId\":\"a\",\"query\":\"yes\",\"limit\":1.5}\n",
        ]{
            assert!(read(&mut &line[..]).is_err());
        }
        let dir = private();
        let engine = Engine::open(dir.path()).unwrap();
        for invalid in [
            "A".repeat(64),
            "r".repeat(64),
            "0".repeat(63),
            "f".repeat(65),
            "雪".repeat(64),
        ] {
            assert!(engine.stage(&[invalid]).is_err());
        }
        let mut keys: Vec<_> = (0..MAX_KEYS).map(key).collect();
        let (missing, removed) = engine.stage(&keys).unwrap();
        assert_eq!(removed, 0);
        assert!(missing.into_iter().eq(0..MAX_KEYS));
        keys.push(key(MAX_KEYS));
        assert!(engine.stage(&keys).is_err());
        let answer = exchange(engine, &[prepare(&[]), search(&"📚".repeat(2048), 128)]);
        assert_eq!(answer[1]["hits"], json!([]));
    }

    #[test]
    fn ties_across_segments_and_plain_query_syntax() {
        let dir = private();
        let doc = "标题\nblueprint 索引检索";
        let rows = run(
            dir.path(),
            &[
                prepare(&[1, 2]),
                add(&[0, 1], &[doc, doc]),
                search("blueprint", 2),
                prepare(&[3, 1, 2]),
                add(&[0], &[doc]),
                search("blueprint", 1),
                prepare(&[1, 3, 2]),
                search("blueprint", 1),
                prepare(&[2, 1, 3]),
                search("blueprint", 1),
                prepare(&[1, 2, 3]),
                search("*:*", 1),
            ],
        );
        for i in [5, 7, 9] {
            assert_eq!(rows[i]["hits"][0]["position"], 0);
        }
        assert_eq!(rows[11]["hits"], json!([]));
        let engine = Engine::open(dir.path()).unwrap();
        let addr = engine.snapshot.addresses[&key(1)];
        let stored: TantivyDocument = engine.snapshot.searcher.doc(addr).unwrap();
        assert!(stored.get_first(engine.fields.body).is_none());
    }
}
