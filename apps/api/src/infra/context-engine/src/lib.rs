use jieba_rs::Jieba;
use std::cell::RefCell;

thread_local! {
    static DICT: Jieba = Jieba::new();
    static INPUT: RefCell<[u8; 16384]> = const { RefCell::new([0; 16384]) };
    static OUTPUT: RefCell<String> = const { RefCell::new(String::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn input() -> *mut u8 {
    INPUT.with_borrow_mut(|buf| buf.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn output() -> *const u8 {
    OUTPUT.with_borrow(|buf| buf.as_ptr())
}

// 一次处理一个有界问题，返回换行分隔的中文词。不接触原文和引用。
#[unsafe(no_mangle)]
pub extern "C" fn segment(len: usize) -> usize {
    INPUT.with_borrow_mut(|buf| {
        let Some(bytes) = buf.get_mut(..len) else {
            return 0;
        };
        let Ok(query) = std::str::from_utf8(bytes) else {
            return 0;
        };
        let terms = DICT.with(|dict| {
            dict.cut_for_search(query, false)
                .into_iter()
                .filter(|t| t.word.chars().count() > 1 && !t.word.is_ascii())
                .map(|t| t.word)
                .collect::<Vec<_>>()
                .join("\n")
        });
        bytes.fill(0);
        let size = terms.len();
        OUTPUT.set(terms);
        size
    })
}
