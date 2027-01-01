use super::*;

const LIMITS: Limits = Limits {
    bytes: 100_000,
    rows: 1000,
    columns: 12,
    cells: 5000,
    record: 1000,
    field: 900,
    frame: 2048,
    batch_rows: 20,
};

type Records = Vec<(u32, Vec<String>)>;

fn parse<'a>(
    chunks: impl IntoIterator<Item = &'a [u8]>,
    limits: Limits,
    target: usize,
) -> Result<Records, Error> {
    let mut reader = read::Reader::new(limits, false);
    let mut records = Vec::new();
    let mut decode = |status: Status, batch: Batch| {
        if status == Status::Need {
            assert!(batch.bytes.is_empty());
            return;
        }
        assert_eq!(batch.ordinal as usize, records.len());
        let mut rest = batch.bytes.as_slice();
        fn number(rest: &mut &[u8]) -> u32 {
            let (word, next) = rest.split_first_chunk::<4>().unwrap();
            *rest = next;
            u32::from_le_bytes(*word)
        }
        let n = number(&mut rest);
        assert!(n > 0 && n <= limits.batch_rows);
        assert!(n == 1 || batch.bytes.len() <= target);
        assert!(batch.bytes.len() <= limits.frame);
        if records.is_empty() {
            assert_eq!(status, Status::Header);
            assert_eq!(n, 1);
        } else {
            assert_eq!(status, Status::Rows);
        }
        for _ in 0..n {
            let line = number(&mut rest);
            let mut row = Vec::new();
            for _ in 0..number(&mut rest) {
                let len = number(&mut rest) as usize;
                let (field, next) = rest.split_at(len);
                row.push(std::str::from_utf8(field).unwrap().to_owned());
                rest = next;
            }
            records.push((line, row));
        }
        assert!(rest.is_empty());
    };
    for mut chunk in chunks {
        while !chunk.is_empty() {
            let mut batch = Batch::default();
            let state = reader.push(chunk, target, limits.batch_rows, &mut batch)?;
            assert!(batch.consumed > 0 || !batch.bytes.is_empty());
            chunk = &chunk[batch.consumed..];
            decode(state, batch);
        }
    }
    loop {
        let mut batch = Batch::default();
        let state = reader.finish(&mut batch)?;
        if state == Status::Done {
            break;
        }
        decode(state, batch);
    }
    Ok(records)
}

fn splits(input: &[u8], expected: Result<Records, Error>) {
    for i in 0..=input.len() {
        assert_eq!(
            parse([&input[..i], &input[i..]], LIMITS, 38),
            expected,
            "切分位置 {i}"
        );
    }
    assert_eq!(parse(input.chunks(1), LIMITS, 1), expected);
}

#[test]
fn physical_lines_empty_fields_and_uneven_rows() {
    let csv = "\u{feff}\r\n\r\"a\nb\",c\n1,2\r\n\"x\r\ny\",1\r\nz,2\r\n\n \r\t\r\"\"\r,\r,,\r\"🍂,中\"\"文\"";
    splits(
        csv.as_bytes(),
        Ok(vec![
            (3, vec!["a\nb".into(), "c".into()]),
            (5, vec!["1".into(), "2".into()]),
            (6, vec!["x\r\ny".into(), "1".into()]),
            (8, vec!["z".into(), "2".into()]),
            (10, vec![" ".into()]),
            (11, vec!["\t".into()]),
            (12, vec!["".into()]),
            (13, vec!["".into(), "".into()]),
            (14, vec!["".into(), "".into(), "".into()]),
            (15, vec!["🍂,中\"文".into()]),
        ]),
    );
    for header in ["\u{fec0}", "？", "中文", " ", "\t"] {
        splits(header.as_bytes(), Ok(vec![(1, vec![header.into()])]));
    }
}

#[test]
fn strict_grammar_and_encoding() {
    use Reason::*;
    for (input, error) in [
        (&b""[..], EmptyFile.at(1, 1)),
        (b"\xef\xbb\xbf\n\r", EmptyFile.at(1, 1)),
        (b",,", EmptyHeader.at(1, 1)),
        (b"\r\n\"\"", EmptyHeader.at(2, 1)),
        (b"\r\nx,\"x\"", DuplicateHeader.at(2, 2)),
        (b"\xef\xbb\xbf\xef\xbb\xbf", DuplicateBom.at(1, 1)),
        (b"\xef\xbb", InvalidUtf8.at(1, 1)),
        (b"h\n\xe0\x80\x80", InvalidUtf8.at(2, 1)),
        (b"h\na,\xf0\x9f\x8d", InvalidUtf8.at(2, 2)),
        (b"h\n\"a\r\nb\xff\r\nc\"", InvalidUtf8.at(3, 1)),
        (b"h\r\na,ab\"", BareQuote.at(2, 2)),
        (b"h\n\"a\" ", AfterQuote.at(2, 1)),
        (b"h\r\n\"a\r\nb\"\"", UnclosedQuote.at(3, 1)),
        (b"h\n\"a\r\n\0\"", ControlCharacter.at(3, 1)),
        (b"h\n,\x1f", ControlCharacter.at(2, 2)),
    ] {
        splits(input, Err(error));
    }
}

#[test]
fn byte_limits_and_pending_records() {
    let input = b"\xef\xbb\xbfh\r\nx\r\n\"1\"\"3\",\r\n";
    let at_limit = Limits {
        bytes: input.len(),
        rows: 2,
        columns: 2,
        cells: 4,
        record: 7,
        field: 3,
        frame: 27,
        ..LIMITS
    };
    assert_eq!(parse([input.as_slice()], at_limit, 20).unwrap().len(), 3);
    for (limits, reason) in [
        (
            Limits {
                bytes: input.len() - 1,
                ..at_limit
            },
            Reason::MaxBytes,
        ),
        (
            Limits {
                rows: 1,
                ..at_limit
            },
            Reason::MaxRows,
        ),
        (
            Limits {
                columns: 1,
                ..at_limit
            },
            Reason::MaxColumns,
        ),
        (
            Limits {
                cells: 3,
                ..at_limit
            },
            Reason::MaxCells,
        ),
        (
            Limits {
                record: 6,
                ..at_limit
            },
            Reason::MaxRecordBytes,
        ),
        (
            Limits {
                field: 2,
                ..at_limit
            },
            Reason::MaxFieldBytes,
        ),
    ] {
        let expected = parse([input.as_slice()], limits, 20).unwrap_err();
        assert_eq!(expected.reason, reason);
        assert_eq!(parse(input.chunks(1), limits, 1), Err(expected));
    }
    let csv = b"h\na\nbb\nccc\ndddd\neeeee\n";
    for target in 1..=64 {
        for batch_rows in 1..=6 {
            let records = parse(
                [csv.as_slice()],
                Limits {
                    batch_rows,
                    ..LIMITS
                },
                target,
            )
            .unwrap();
            assert_eq!(records.len(), 6);
            assert_eq!(records[5].1, ["eeeee"]);
        }
    }
}

fn frame(rows: &[&[&str]]) -> Vec<u8> {
    let mut data = (rows.len() as u32).to_le_bytes().to_vec();
    for row in rows {
        data.extend_from_slice(&0u32.to_le_bytes());
        data.extend_from_slice(&(row.len() as u32).to_le_bytes());
        for text in *row {
            data.extend_from_slice(&(text.len() as u32).to_le_bytes());
            data.extend_from_slice(text.as_bytes());
        }
    }
    data
}

fn write(writer: &mut write::Writer, rows: &[&[&str]]) -> Result<Vec<u8>, Error> {
    let input = frame(rows);
    let mut batch = Batch::default();
    assert_eq!(
        writer.push(&input, LIMITS.frame, LIMITS.batch_rows, &mut batch)?,
        Status::Bytes
    );
    assert_eq!(batch.consumed, input.len());
    Ok(batch.bytes)
}

#[test]
fn canonical_bytes_and_neutralization() {
    let mut writer = write::Writer::new(LIMITS);
    assert_eq!(
        write(&mut writer, &[&["=a"]]).unwrap(),
        b"\xef\xbb\xbf'=a\r\n"
    );
    assert_eq!(
        write(
            &mut writer,
            &[&[""], &["\t"], &["\r"], &["\n"], &["'=1"], &[" =\"a,b\""]]
        )
        .unwrap(),
        b"\"\"\r\n'\t\r\n\"'\r\"\r\n\"'\n\"\r\n'=1\r\n\"' =\"\"a,b\"\"\"\r\n"
    );
    for prefix in ['=', '+', '-', '@', '＝', '＋', '－', '＠'] {
        let input = format!("\u{3000}{prefix}1");
        assert_eq!(
            write(&mut writer, &[&[&input]]).unwrap(),
            format!("'{input}\r\n").as_bytes()
        );
    }
    assert_eq!(writer.finish(), Ok(Status::Done));
    let mut writer = write::Writer::new(LIMITS);
    let csv = write(&mut writer, &[&["\u{feff}a", "b"]]).unwrap();
    assert_eq!(csv, "\u{feff}\"\u{feff}a\",b\r\n".as_bytes());
    splits(&csv, Ok(vec![(1, vec!["\u{feff}a".into(), "b".into()])]));
}

#[test]
fn write_limits_and_headers() {
    use Reason::*;
    for (header, reason) in [
        (&[][..], EmptyHeader),
        (&["", ""], EmptyHeader),
        (&["x", "x"], DuplicateHeader),
        (&["=x", "'=x"], DuplicateHeader),
        (&["'＠x", "＠x"], DuplicateHeader),
        (&["\0"], ControlCharacter),
    ] {
        assert_eq!(
            write(&mut write::Writer::new(LIMITS), &[header])
                .unwrap_err()
                .reason,
            reason
        );
    }
    let limits = Limits {
        bytes: 14,
        rows: 1,
        columns: 1,
        cells: 2,
        record: 6,
        field: 3,
        ..LIMITS
    };
    let mut writer = write::Writer::new(limits);
    write(&mut writer, &[&["h"]]).unwrap();
    assert_eq!(write(&mut writer, &[&["=\""]]).unwrap(), b"\"'=\"\"\"\r\n");
    for (adjusted, reason) in [
        (
            Limits {
                bytes: 13,
                ..limits
            },
            MaxBytes,
        ),
        (Limits { cells: 1, ..limits }, MaxCells),
        (
            Limits {
                record: 5,
                ..limits
            },
            MaxRecordBytes,
        ),
        (Limits { field: 2, ..limits }, MaxFieldBytes),
    ] {
        let mut writer = write::Writer::new(adjusted);
        write(&mut writer, &[&["h"]]).unwrap();
        assert_eq!(write(&mut writer, &[&["=\""]]).unwrap_err().reason, reason);
    }
    let mut writer = write::Writer::new(LIMITS);
    write(&mut writer, &[&["h"]]).unwrap();
    assert_eq!(
        write(&mut writer, &[&["a", "b"]]),
        Err(ColumnMismatch.at(2, 2))
    );
}

#[test]
fn writer_error_positions_ignore_batching() {
    for split in [false, true] {
        let mut writer = write::Writer::new(Limits { rows: 1, ..LIMITS });
        write(&mut writer, &[&["h\n1"]]).unwrap();
        let first = &["a\r\nb\rc"][..];
        let result = if split {
            write(&mut writer, &[first]).unwrap();
            write(&mut writer, &[&["d"]])
        } else {
            write(&mut writer, &[first, &["d"]])
        };
        assert_eq!(result, Err(Reason::MaxRows.at(6, 1)));
    }
}

#[test]
fn malformed_frames_fail_closed() {
    let valid = frame(&[&["名字", "x"]]);
    let check = |input: &[u8]| {
        let mut writer = write::Writer::new(LIMITS);
        writer.push(
            input,
            LIMITS.frame,
            LIMITS.batch_rows,
            &mut Batch::default(),
        )
    };
    for i in 0..valid.len() {
        assert_eq!(check(&valid[..i]), Err(protocol()));
    }
    for pos in [0, 4, 8, 12] {
        let mut bytes = valid.clone();
        bytes[pos..pos + 4].copy_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(check(&bytes), Err(protocol()));
    }
    let mut bytes = valid.clone();
    bytes.push(0);
    assert_eq!(check(&bytes), Err(protocol()));
    bytes.pop();
    bytes[16] = 0xff;
    assert_eq!(check(&bytes), Err(Reason::InvalidUtf8.at(1, 1)));
}

#[test]
fn abi_enforces_lifecycle_and_progress() {
    let begin = || start(0, 100, 10, 2, 20, 10, 8, 30, 2);
    assert_eq!(version(), 3);
    assert_eq!(start(2, 100, 10, 2, 20, 10, 8, 41, 2), 100);
    assert_eq!(start(0, 100, 10, 2, 20, 10, 8, 29, 2), 100);
    assert_eq!(begin(), 0);
    assert_eq!(begin(), 100);
    assert!(reserve(31).is_null());
    assert!(!reserve(3).is_null());
    assert!(reserve(2).is_null());
    assert_eq!(push(usize::MAX, 1, 20, 1), 100);
    assert_eq!(length(), 0);
    assert_eq!(begin(), 0);
    assert!(!reserve(3).is_null());
    INSTANCE.with_borrow_mut(|instance| {
        instance
            .session
            .as_mut()
            .unwrap()
            .input
            .copy_from_slice(b"h\nx");
    });
    assert_eq!(push(0, 3, 20, 1), 1);
    assert_eq!((consumed(), ordinal(), length()), (2, 0, 17));
    assert_eq!(push(2, 1, 20, 1), 0);
    assert_eq!(finish(20, 1), 2);
    assert_eq!((consumed(), ordinal(), length()), (0, 1, 17));
    assert_eq!(finish(20, 1), 3);
    assert_eq!(finish(20, 1), 100);
    assert_eq!(begin(), 0);
    assert_eq!(finish(20, 1), Reason::EmptyFile as u32);
    assert_eq!((line(), column(), length()), (1, 1, 0));
    abort();
    abort();
    assert_eq!((line(), column(), length()), (0, 0, 0));
}

#[test]
fn bulk_copy_respects_the_first_exhausted_budget() {
    let text = format!("h\r\n\"{}\r\n{}\"\n", "a".repeat(300), "文".repeat(110));
    let input = text.as_bytes();
    let limits = Limits {
        field: 632,
        record: 634,
        bytes: input.len(),
        ..LIMITS
    };
    let records = parse([input], limits, 32).unwrap();
    assert_eq!(records[1].1[0].len(), 632);
    assert_eq!(parse(input.chunks(17), limits, 32).unwrap(), records);
    for (budget, reason) in [
        (
            Limits {
                field: 631,
                ..limits
            },
            Reason::MaxFieldBytes,
        ),
        (
            Limits {
                record: 620,
                ..limits
            },
            Reason::MaxRecordBytes,
        ),
        (
            Limits {
                bytes: 600,
                ..limits
            },
            Reason::MaxBytes,
        ),
    ] {
        for chunk in [1, 2, 13, 256, input.len()] {
            assert_eq!(parse(input.chunks(chunk), budget, 32), Err(reason.at(3, 1)));
        }
    }
}

#[test]
fn escaped_segments_and_record_budget() {
    for text in [
        "\"".repeat(400),
        "字,\"界\"\r\n".repeat(60),
        format!(
            "\"{}\"{}\"{}\"",
            "中".repeat(33),
            "a".repeat(128),
            "🌏".repeat(31)
        ),
        format!("{}\"", "z".repeat(511)),
        format!("{}\"", "z".repeat(15)),
        format!("{}\"", "z".repeat(14)),
    ] {
        let expected = format!("\"{}\"", text.replace('"', "\"\""));
        let make = |record| {
            let mut writer = write::Writer::new(Limits { record, ..LIMITS });
            write(&mut writer, &[&["h"]]).unwrap();
            write(&mut writer, &[&[&text]])
        };
        assert_eq!(
            make(expected.len()).unwrap(),
            format!("{expected}\r\n").as_bytes()
        );
        assert_eq!(
            make(expected.len() - 1).unwrap_err().reason,
            Reason::MaxRecordBytes
        );
    }
}

#[test]
fn writer_positions_after_plain_runs() {
    for offset in 0..=32 {
        let mut writer = write::Writer::new(LIMITS);
        write(&mut writer, &[&["a", "b"]]).unwrap();
        let text = format!(
            "{}\"{},{}\r\n\r{}\n\t\x1f",
            "a".repeat(offset),
            "b".repeat(63),
            "c".repeat(127),
            "中".repeat(65)
        );
        assert_eq!(
            write(&mut writer, &[&["z", &text]]),
            Err(Reason::ControlCharacter.at(5, 2))
        );
    }
}
