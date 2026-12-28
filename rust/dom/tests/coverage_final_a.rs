#![allow(clippy::all, clippy::pedantic)]
use nwsapi::rtdom::Tree;

#[test]
fn coverage_final_a_id_and_cold_soa_and_bloom() {
    // 1. Empty id and cold SOA queries (first + all)
    let html = r#"<!DOCTYPE html>
<html>
<body>
  <main id="app" class="shell">
    <section class="panel">
      <div id="hero" class="card active">
        <p class="lead">One</p>
        <span class="badge">Two</span>
        <span class="badge extra">Three</span>
      </div>
      <div class="card blocked">
        <p class="lead">Four</p>
      </div>
      <div class="card">
        <span class="note">Five</span>
      </div>
      <ul class="list">
        <li class="item">A</li>
        <li class="item">B</li>
        <li class="item">C</li>
        <li class="item">D</li>
      </ul>
    </section>
  </main>
</body>
</html>"#;
    let tree = Tree::parse(html);

    // get_element_by_id: empty, hit, miss
    assert!(tree.get_element_by_id("").is_none());
    assert!(tree.get_element_by_id("hero").is_some());
    assert!(tree.get_element_by_id("missing-id").is_none());

    // query_selector (cold_soa_query_first)
    assert!(tree.query_selector("div.card:not(.blocked)").is_some());
    assert!(tree.query_selector(".card.active").is_some());
    assert!(tree.query_selector(".card:not(.blocked)").is_some());
    assert!(tree.query_selector("p.lead + span.badge").is_some());
    assert!(tree.query_selector("p.lead ~ span.extra").is_some());
    assert!(tree.query_selector("DIV.card").is_some());
    assert!(tree.query_selector("li.item:nth-child(2)").is_some());
    assert!(tree.query_selector("li.item:nth-last-child(2)").is_some());
    assert!(tree.query_selector("*|div.card").is_some());

    // query_selector_all (cold_soa_query_all)
    assert_eq!(tree.query_selector_all("div.card:not(.blocked)").len(), 2);
    assert_eq!(tree.query_selector_all(".card:not(.blocked)").len(), 2);
    assert_eq!(tree.query_selector_all("p.lead + span.badge").len(), 1);
    assert_eq!(tree.query_selector_all("p.lead ~ span.badge").len(), 2);
    assert_eq!(tree.query_selector_all("li.item:nth-child(2n)").len(), 2);
    assert_eq!(
        tree.query_selector_all("li.item:nth-last-child(2)").len(),
        1
    );

    // Ancestor bloom filter (k >= 2: 3+ compounds)
    assert_eq!(tree.query_selector_all("main section span.badge").len(), 2);
    assert_eq!(tree.query_selector_all("aside section span.badge").len(), 0);
    // Second query hits ancestor_bloom_lookup cache
    assert_eq!(
        tree.query_selector_all("main > section > div.card").len(),
        3
    );
}

#[test]
fn coverage_final_a_bulk_has_and_pseudos_and_column() {
    // Build a larger tree to trigger BulkHas + hot SOA + NATIVE_HAS_POLICY
    let mut html = String::from("<!DOCTYPE html><html><body>");
    for i in 0..80 {
        if i % 2 == 0 {
            html.push_str(&format!(
                "<div id=\"d{i}\" class=\"card\"><span class=\"badge\">x</span></div>"
            ));
        } else {
            html.push_str(&format!(
                "<div id=\"d{i}\" class=\"card\"><span>y</span></div>"
            ));
        }
    }
    html.push_str(
        r#"
  <form>
    <optgroup disabled><option>Opt1</option></optgroup>
    <option disabled>Opt2</option>
    <textarea readonly>ro</textarea>
    <textarea>rw</textarea>
  </form>
  <div><p>1</p><p>2</p><span>only</span></div>
  <svg xmlns="http://www.w3.org/2000/svg"><rect x="1" xlink:href="a"/></svg>
  <table>
    <colgroup><col class="c1"><col class="c2" span="2"></colgroup>
    <tbody><tr><td>1</td><td>2</td><td>3</td></tr></tbody>
  </table>
</body></html>"#,
    );
    let tree = Tree::parse(&html);

    // BulkHas descendant & child & empty witnesses
    assert_eq!(tree.query_selector_all("div.card:has(.badge)").len(), 40);
    assert_eq!(tree.query_selector_all("div.card:has(> .badge)").len(), 40);
    assert_eq!(tree.query_selector_all("div.card:has(.nope)").len(), 0);

    // Hot SOA get_element_by_id & #id
    assert!(tree.get_element_by_id("d0").is_some());
    assert!(tree.get_element_by_id("missing").is_none());
    assert!(tree.query_selector("#d1").is_some());

    // Form pseudos: :disabled, :enabled, :read-write, non-HTML
    assert_eq!(tree.query_selector_all("option:disabled").len(), 2);
    assert_eq!(tree.query_selector_all("textarea:read-write").len(), 1);
    assert_eq!(tree.query_selector_all("rect:disabled").len(), 0);

    // :only-of-type failing on prev/next sibling
    assert_eq!(tree.query_selector_all("p:only-of-type").len(), 0);
    assert_eq!(tree.query_selector_all("span:only-of-type").len(), 81);

    // Column combinator
    assert_eq!(tree.query_selector_all("col.c2 || td").len(), 2);
}
