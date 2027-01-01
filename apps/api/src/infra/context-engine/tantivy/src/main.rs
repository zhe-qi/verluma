use jieba_rs::Jieba;
use serde_json::{Value as Json, json};
use std::{
    io::{self, BufRead},
    time::Instant,
};
use tantivy::{Index, TantivyDocument, collector::TopDocs, doc, schema::*};

mod disk;

fn terms(dict: &Jieba, text: &str) -> String {
    dict.cut_for_search(text, false)
        .iter()
        .map(|t| t.word)
        .filter(|w| w.chars().count() > 1 && w.chars().all(char::is_alphanumeric))
        .collect::<Vec<_>>()
        .join(" ")
}

fn literal(body: Field, text: &str) -> tantivy::query::BooleanQuery {
    tantivy::query::BooleanQuery::union(
        text.split_whitespace()
            .map(|token| {
                Box::new(tantivy::query::TermQuery::new(
                    Term::from_field_text(body, &token.to_lowercase()),
                    IndexRecordOption::WithFreqs,
                )) as Box<dyn tantivy::query::Query>
            })
            .collect(),
    )
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--index" || arg == "--index-v3")
    {
        // 第三方库的错误和 panic 可能含路径、词项或正文。磁盘协议只允许发送成功回执。
        std::panic::set_hook(Box::new(|_| std::process::exit(1)));
        return disk::run().map_err(|_| "磁盘检索终止".into());
    }
    let mode = std::env::args().nth(1);
    let serve = mode.as_deref() == Some("--serve");
    let live = serve || mode.as_deref() == Some("--search");
    let start = Instant::now();
    let dict = Jieba::new();
    let terms = |text: &str| terms(&dict, text);
    // 只复用完全相同且顺序一致的已授权快照。变更时先构建完整新索引，再替换旧实例。
    let mut cached: Option<(Json, tantivy::Searcher, Field, Field)> = None;
    let mut input = io::stdin().lock();
    loop {
        let data: Json = if serve {
            let mut line = String::new();
            if input.read_line(&mut line)? == 0 {
                break;
            }
            serde_json::from_str(&line)?
        } else {
            serde_json::from_reader(&mut input)?
        };
        let items = if live {
            &data["documents"]
        } else {
            &data["docs"]
        };
        let docs = items.as_array().ok_or("缺少文档")?;
        if live
            && (data["version"] != 1
                || docs.is_empty()
                || docs.len() > if serve { 512 } else { 96 }
                || (serve && !data["requestId"].is_string()))
        {
            return Err("检索输入无效".into());
        }
        if cached
            .as_ref()
            .is_none_or(|(previous, ..)| previous != items)
        {
            let mut schema = Schema::builder();
            let id = schema.add_text_field("id", STORED);
            let body = schema.add_text_field("body", TEXT);
            let index = Index::create_in_ram(schema.build());
            let mut writer = index.writer_with_num_threads(1, 20_000_000)?;
            for (position, item) in docs.iter().enumerate() {
                let (label, text) = if live {
                    (position.to_string(), item)
                } else {
                    (
                        item["id"].as_str().ok_or("缺少标识")?.to_string(),
                        &item["body"],
                    )
                };
                writer
                    .add_document(doc!(id=>label,body=>terms(text.as_str().ok_or("候选无效")?)))?;
            }
            writer.commit()?;
            let reader = index.reader()?;
            cached = Some((items.clone(), reader.searcher(), id, body));
        }
        let (_, searcher, id, body) = cached.as_ref().ok_or("索引未就绪")?;
        let (id, body) = (*id, *body);
        let build_ms = start.elapsed().as_secs_f64() * 1000.;
        if live {
            // 使用分词后的普通词项，不将用户文本解释为查询表达式。
            let text = terms(data["query"].as_str().ok_or("缺少查询")?);
            let query = literal(body, &text);
            let mut scores = vec![0.0_f32; docs.len()];
            for (score, addr) in
                searcher.search(&query, &TopDocs::with_limit(docs.len()).order_by_score())?
            {
                let doc: TantivyDocument = searcher.doc(addr)?;
                let position: usize = doc.get_first(id).unwrap().as_str().unwrap().parse()?;
                scores[position] = score;
            }
            if serve {
                println!(
                    "{}",
                    json!({"version":1,"requestId":data["requestId"],"scores":scores})
                );
                continue;
            }
            println!("{}", json!({"version":1,"scores":scores}));
            return Ok(());
        }
        let mut rows = vec![];
        for item in data["queries"].as_array().unwrap() {
            let start = Instant::now();
            let query = literal(body, &terms(item.as_str().ok_or("缺少查询")?));
            let mut hits = vec![];
            for (_, addr) in searcher.search(&query, &TopDocs::with_limit(16).order_by_score())? {
                let doc: TantivyDocument = searcher.doc(addr)?;
                hits.push(doc.get_first(id).unwrap().as_str().unwrap().to_owned());
            }
            rows.push(json!({"hits":hits,"ms":start.elapsed().as_secs_f64()*1000.}));
        }
        println!("{}", json!({"rows":rows,"buildMs":build_ms}));
        break;
    }
    Ok(())
}
