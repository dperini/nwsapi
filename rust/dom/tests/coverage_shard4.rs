#![allow(clippy::all, clippy::pedantic)]
use nwsapi::Tree;

#[test]
fn core_shard4() {
    // system_id == Some("") in DoctypeToken
    let tree = Tree::parse("<!DOCTYPE html PUBLIC \"\" \"\"><p>hi</p><br><style>a & b</style>");
    let sel = tree.compile_selector("p").unwrap();
    assert_eq!(sel.select(&tree, None).len(), 1);

    // select / option / optgroup / hr / datalist
    let sel_tree = Tree::parse(
        "<select><optgroup label='g'><option>a</option></optgroup><hr><datalist><option>b</option></datalist></select>",
    );
    let opt_sel = sel_tree.compile_selector("option").unwrap();
    assert_eq!(opt_sel.select(&sel_tree, None).len(), 2);
}
