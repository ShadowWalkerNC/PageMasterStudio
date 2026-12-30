//! End-to-end integration tests for `pagemaster-cli` (Slice 5 — CLI & MX).

use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
use pagemaster_lib::db::{Database, db_path};
use serde_json::Value;
use std::fs;
use std::io::{Cursor, Write};
use std::path::Path;
use std::process::{Command, Output};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

fn cli_bin() -> &'static str {
    env!("CARGO_BIN_EXE_pagemaster-cli")
}

fn run_cli(args: &[&str], envs: &[(&str, &Path)]) -> Output {
    let mut cmd = Command::new(cli_bin());
    cmd.args(args);
    // Clear ambient env vars so tests never accidentally inherit host overrides.
    cmd.env_remove("PAGEMASTER_DB");
    cmd.env_remove("PAGEMASTER_DATA_DIR");
    for (k, v) in envs {
        cmd.env(k, v);
    }
    cmd.output().expect("failed to execute pagemaster-cli")
}

fn parse_json_stdout(output: &Output) -> Value {
    let stdout = String::from_utf8_lossy(&output.stdout);
    serde_json::from_str(stdout.trim()).unwrap_or_else(|e| {
        panic!(
            "Expected JSON on stdout, parse failed: {e}\nstdout:\n{stdout}\nstderr:\n{}",
            String::from_utf8_lossy(&output.stderr)
        )
    })
}

fn write_test_png(path: &Path, r: u8, g: u8, b: u8) {
    let img = RgbaImage::from_pixel(64, 64, Rgba([r, g, b, 255]));
    let mut cursor = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(img)
        .write_to(&mut cursor, ImageFormat::Png)
        .unwrap();
    fs::write(path, cursor.into_inner()).unwrap();
}

fn tiny_png_bytes(r: u8, g: u8, b: u8) -> Vec<u8> {
    let img = RgbaImage::from_pixel(48, 48, Rgba([r, g, b, 255]));
    let mut cursor = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(img)
        .write_to(&mut cursor, ImageFormat::Png)
        .unwrap();
    cursor.into_inner()
}

fn build_synthetic_epub(path: &Path) {
    let cover_png = tiny_png_bytes(160, 80, 40);
    let fig_png = tiny_png_bytes(40, 120, 180);

    let container_xml = br#"<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#;

    let opf = br#"<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Synthetic EPUB River</dc:title>
    <dc:creator>CLI Test Author</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cov" href="images/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="fig1" href="images/river.png" media-type="image/png"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>"#;

    let nav = br#"<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="ch1.xhtml">Chapter One</a></li>
      <li><a href="ch2.xhtml">Chapter Two</a></li>
    </ol>
  </nav>
</body>
</html>"#;

    let ch1 = br#"<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <h1>Chapter One</h1>
  <p>First synthetic paragraph with <strong>bold</strong> and <em>italic</em> words.</p>
  <span epub:type="pagebreak" title="2"/>
  <figure style="float: left">
    <img src="images/river.png" alt="Blue river illustration"/>
    <figcaption>River crossing plate.</figcaption>
  </figure>
  <p>Second synthetic paragraph beside the river.</p>
</body>
</html>"#;

    let ch2 = br#"<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <h1>Chapter Two</h1>
  <p>Third synthetic section for page three.</p>
  <span epub:type="pagebreak" title="4"/>
  <p>Fourth synthetic section for page four.</p>
</body>
</html>"#;

    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    let entries: Vec<(&str, &[u8], SimpleFileOptions)> = vec![
        ("mimetype", b"application/epub+zip", stored),
        ("META-INF/container.xml", container_xml, deflated),
        ("OEBPS/content.opf", opf, deflated),
        ("OEBPS/nav.xhtml", nav, deflated),
        ("OEBPS/ch1.xhtml", ch1, deflated),
        ("OEBPS/ch2.xhtml", ch2, deflated),
        ("OEBPS/images/cover.png", &cover_png, stored),
        ("OEBPS/images/river.png", &fig_png, stored),
    ];

    for (name, data, opts) in entries {
        zip.start_file(name, opts).unwrap();
        zip.write_all(data).unwrap();
    }
    let bytes = zip.finish().unwrap().into_inner();
    fs::write(path, bytes).unwrap();
}

#[test]
fn help_version_and_deterministic_error_exit_codes() {
    let dir = tempfile::tempdir().unwrap();
    let db_file = dir.path().join("errors.db");
    let db_str = db_file.to_str().unwrap();

    // Global --help -> 0
    let help = run_cli(&["--help"], &[]);
    assert_eq!(help.status.code(), Some(0));
    let help_out = String::from_utf8_lossy(&help.stdout);
    assert!(help_out.contains("pagemaster-cli"));
    assert!(help_out.contains("create-book"));
    assert!(help_out.contains("manifest"));

    // Per-subcommand --help after subcommand -> 0
    let sub_help = run_cli(&["export-pdf", "--help"], &[]);
    assert_eq!(sub_help.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&sub_help.stdout).contains("--bleed"));

    // --version -> 0
    let ver = run_cli(&["--version", "--json"], &[]);
    assert_eq!(ver.status.code(), Some(0));
    let ver_json = parse_json_stdout(&ver);
    assert_eq!(ver_json["ok"], true);
    assert_eq!(ver_json["command"], "version");

    // Unknown subcommand with --json -> exit 2
    let unknown = run_cli(&["--json", "nonexistent-cmd"], &[]);
    assert_eq!(unknown.status.code(), Some(2));
    let unk_json = parse_json_stdout(&unknown);
    assert_eq!(unk_json["ok"], false);
    assert_eq!(unk_json["error"]["exit_code"], 2);

    // Invalid create-book args (missing --author) -> exit 2
    let bad_args = run_cli(
        &["create-book", "--title", "Only Title", "--db", db_str, "--json"],
        &[],
    );
    assert_eq!(bad_args.status.code(), Some(2));
    let bad_json = parse_json_stdout(&bad_args);
    assert_eq!(bad_json["ok"], false);
    assert_eq!(bad_json["error"]["exit_code"], 2);
    assert!(!db_file.exists(), "invalid args must not create DB");

    // Missing book -> exit 3
    let missing = run_cli(&["--db", db_str, "inspect", "missing-book-id", "--json"], &[]);
    assert_eq!(missing.status.code(), Some(3));
    let missing_json = parse_json_stdout(&missing);
    assert_eq!(missing_json["ok"], false);
    assert_eq!(missing_json["error"]["exit_code"], 3);

    // Validate on newly created book with blank pages -> exit 4
    let created = run_cli(
        &[
            "--db",
            db_str,
            "--json",
            "create-book",
            "--title",
            "Blank Draft",
            "--author",
            "QA",
        ],
        &[],
    );
    assert_eq!(created.status.code(), Some(0));
    let created_json = parse_json_stdout(&created);
    let book_id = created_json["data"]["book"]["id"].as_str().unwrap();

    let val_fail = run_cli(&["--db", db_str, "validate", book_id, "--json"], &[]);
    assert_eq!(val_fail.status.code(), Some(4));
    let val_json = parse_json_stdout(&val_fail);
    assert_eq!(val_json["ok"], false);
    assert_eq!(val_json["error"]["exit_code"], 4);

    // Missing page in update-page -> exit 3
    let missing_page = run_cli(
        &[
            "--db",
            db_str,
            "update-page",
            book_id,
            "missing-page-id",
            "--text",
            "Hello",
            "--json",
        ],
        &[],
    );
    assert_eq!(missing_page.status.code(), Some(3));
    let mp_json = parse_json_stdout(&missing_page);
    assert_eq!(mp_json["error"]["exit_code"], 3);
}

#[test]
fn dry_run_does_not_create_or_mutate_db_or_output_files() {
    let dir = tempfile::tempdir().unwrap();
    let dry_db = dir.path().join("never-created.db");
    let dry_db_str = dry_db.to_str().unwrap();

    // Dry-run create-book on non-existent DB must succeed and NOT create DB file
    let dry_create = run_cli(
        &[
            "--db",
            dry_db_str,
            "--dry-run",
            "--json",
            "create-book",
            "--title",
            "Dry Book",
            "--author",
            "Dry Author",
        ],
        &[],
    );
    assert_eq!(dry_create.status.code(), Some(0));
    let dc_json = parse_json_stdout(&dry_create);
    assert_eq!(dc_json["ok"], true);
    assert_eq!(dc_json["data"]["dry_run"], true);
    assert!(!dry_db.exists(), "--dry-run must not create DB file");

    // Dry-run list on non-existent DB must succeed and NOT create DB file
    let dry_list = run_cli(&["--db", dry_db_str, "--dry-run", "list", "--json"], &[]);
    assert_eq!(dry_list.status.code(), Some(0));
    assert!(!dry_db.exists(), "--dry-run list must not create DB file");

    // Now create a real book, fill pages, and verify dry-run update-page & export-pdf don't mutate
    let real_db = dir.path().join("real.db");
    let real_db_str = real_db.to_str().unwrap();
    let created = run_cli(
        &[
            "--db",
            real_db_str,
            "--json",
            "create-book",
            "--title",
            "Real Dry Check",
            "--author",
            "QA",
            "--pages",
            "4",
        ],
        &[],
    );
    assert_eq!(created.status.code(), Some(0));
    let c_json = parse_json_stdout(&created);
    let book_id = c_json["data"]["book"]["id"].as_str().unwrap().to_string();
    let pages = c_json["data"]["pages"].as_array().unwrap();
    for (idx, p) in pages.iter().enumerate() {
        let pid = p["id"].as_str().unwrap();
        let txt = format!("Initial text page {}", idx + 1);
        let up = run_cli(
            &[
                "--db",
                real_db_str,
                "update-page",
                &book_id,
                pid,
                "--text",
                &txt,
                "--json",
            ],
            &[],
        );
        assert_eq!(up.status.code(), Some(0));
    }

    let first_pid = pages[0]["id"].as_str().unwrap();
    let dry_update = run_cli(
        &[
            "--db",
            real_db_str,
            "--dry-run",
            "update-page",
            &book_id,
            first_pid,
            "--text",
            "SHOULD NOT BE WRITTEN",
            "--json",
        ],
        &[],
    );
    assert_eq!(dry_update.status.code(), Some(0));
    let du_json = parse_json_stdout(&dry_update);
    assert_eq!(du_json["data"]["dry_run"], true);

    let dry_pdf_out = dir.path().join("should-not-exist.pdf");
    let dry_pdf = run_cli(
        &[
            "--db",
            real_db_str,
            "--dry-run",
            "export-pdf",
            &book_id,
            "--out",
            dry_pdf_out.to_str().unwrap(),
            "--json",
        ],
        &[],
    );
    assert_eq!(dry_pdf.status.code(), Some(0));
    assert!(!dry_pdf_out.exists(), "--dry-run export-pdf must not write PDF");

    let db = Database::open(&real_db).unwrap();
    let stored = db.get_book(&book_id).unwrap();
    assert_eq!(stored.pages[0].text, "Initial text page 1");
}

#[test]
fn full_synthetic_workflow_and_database_verification() {
    let dir = tempfile::tempdir().unwrap();
    let db_file = dir.path().join("workflow.db");
    let db_str = db_file.to_str().unwrap();

    let cover_png = dir.path().join("cover.png");
    let page1_png = dir.path().join("page1.png");
    write_test_png(&cover_png, 200, 90, 45);
    write_test_png(&page1_png, 40, 140, 210);

    // 1. create-book
    let create_out = run_cli(
        &[
            "--db",
            db_str,
            "--json",
            "create-book",
            "--title",
            "Synthetic Rocket",
            "--author",
            "Ada Script",
            "--age-band",
            "4-7",
            "--trim",
            "square-8x8",
            "--pages",
            "4",
        ],
        &[],
    );
    assert_eq!(create_out.status.code(), Some(0));
    let create_json = parse_json_stdout(&create_out);
    let book_id = create_json["data"]["book"]["id"].as_str().unwrap().to_string();
    let initial_pages = create_json["data"]["pages"].as_array().unwrap().clone();
    assert_eq!(initial_pages.len(), 4);
    let p1_id = initial_pages[0]["id"].as_str().unwrap().to_string();
    let p2_id = initial_pages[1]["id"].as_str().unwrap().to_string();

    // 2. add-page --after p2_id (global flags AFTER subcommand too!)
    let add_out = run_cli(
        &[
            "add-page",
            &book_id,
            "--after",
            &p2_id,
            "--text",
            "Inserted **middle** spread text.",
            "--layout",
            "side-by-side",
            "--align",
            "center",
            "--size",
            "lg",
            "--db",
            db_str,
            "--json",
        ],
        &[],
    );
    assert_eq!(add_out.status.code(), Some(0));
    let add_json = parse_json_stdout(&add_out);
    assert_eq!(add_json["data"]["page"]["position"], 3);
    assert_eq!(add_json["data"]["book"]["page_count"], 5);
    let added_id = add_json["data"]["page"]["id"].as_str().unwrap().to_string();

    // 3. update-page on all original 4 pages
    for (idx, p) in initial_pages.iter().enumerate() {
        let pid = p["id"].as_str().unwrap();
        let text = format!("Synthetic page {} story text with *stars*.", idx + 1);
        let layout = if idx == 0 { "art-top" } else { "text-only" };
        let up_out = run_cli(
            &[
                "--db",
                db_str,
                "update-page",
                &book_id,
                pid,
                "--text",
                &text,
                "--layout",
                layout,
                "--align",
                "left",
                "--size",
                "md",
                "--fit",
                "contain",
                "--json",
            ],
            &[],
        );
        assert_eq!(up_out.status.code(), Some(0));
    }

    // 4. attach-image cover & page 1 (with --alt and --caption)
    let cov_out = run_cli(
        &[
            "--db",
            db_str,
            "attach-image",
            &book_id,
            "--cover",
            "--file",
            cover_png.to_str().unwrap(),
            "--alt",
            "Orange synthetic cover square",
            "--json",
        ],
        &[],
    );
    assert_eq!(cov_out.status.code(), Some(0));

    let p1_art_out = run_cli(
        &[
            "--db",
            db_str,
            "attach-image",
            &book_id,
            "--page",
            &p1_id,
            "--file",
            page1_png.to_str().unwrap(),
            "--alt",
            "Blue synthetic rocket square",
            "--caption",
            "Launch pad plate",
            "--json",
        ],
        &[],
    );
    assert_eq!(p1_art_out.status.code(), Some(0));

    // 5. validate --bleed
    let val_out = run_cli(&["--db", db_str, "validate", &book_id, "--bleed", "--json"], &[]);
    assert_eq!(val_out.status.code(), Some(0));
    let val_json = parse_json_stdout(&val_out);
    assert_eq!(val_json["data"]["ok_to_export"], true);
    assert_eq!(val_json["data"]["publication_valid"], true);

    // 6. export-pdf, export-epub, export-backup
    let pdf_path = dir.path().join("rocket.pdf");
    let epub_path = dir.path().join("rocket.epub");
    let backup_path = dir.path().join("rocket.pagemaster");

    let pdf_out = run_cli(
        &[
            "--db",
            db_str,
            "export-pdf",
            &book_id,
            "--out",
            pdf_path.to_str().unwrap(),
            "--bleed",
            "--json",
        ],
        &[],
    );
    assert_eq!(pdf_out.status.code(), Some(0));
    assert!(fs::read(&pdf_path).unwrap().starts_with(b"%PDF-"));

    let epub_out = run_cli(
        &[
            "--db",
            db_str,
            "export-epub",
            &book_id,
            "--out",
            epub_path.to_str().unwrap(),
            "--json",
        ],
        &[],
    );
    assert_eq!(epub_out.status.code(), Some(0));
    assert!(fs::read(&epub_path).unwrap().starts_with(b"PK\x03\x04"));

    let bak_out = run_cli(
        &[
            "--db",
            db_str,
            "export-backup",
            &book_id,
            "--out",
            backup_path.to_str().unwrap(),
            "--json",
        ],
        &[],
    );
    assert_eq!(bak_out.status.code(), Some(0));
    assert!(fs::read(&backup_path).unwrap().starts_with(b"PK\x03\x04"));

    // 7. list, inspect, manifest
    let list_out = run_cli(
        &[
            "--db",
            db_str,
            "list",
            "--search",
            "Rocket",
            "--age-band",
            "4-7",
            "--json",
        ],
        &[],
    );
    assert_eq!(list_out.status.code(), Some(0));
    let list_json = parse_json_stdout(&list_out);
    assert_eq!(list_json["data"]["count"], 1);

    let inspect_out = run_cli(&["--db", db_str, "inspect", &book_id, "--json"], &[]);
    assert_eq!(inspect_out.status.code(), Some(0));
    let inspect_json = parse_json_stdout(&inspect_out);
    assert_eq!(inspect_json["data"]["summary"]["illustrated_pages"], 1);

    let manifest_out = run_cli(&["--db", db_str, "manifest", &book_id, "--json"], &[]);
    assert_eq!(manifest_out.status.code(), Some(0));
    let man_json = parse_json_stdout(&manifest_out);
    assert_eq!(man_json["data"]["book"]["id"], book_id);
    assert_eq!(man_json["data"]["pages"].as_array().unwrap().len(), 5);
    assert_eq!(man_json["data"]["assets"]["cover"]["present"], true);
    assert_eq!(man_json["data"]["assets"]["pages"][0]["image_present"], true);
    assert_eq!(man_json["data"]["validation"]["publication_valid"], true);

    // 8. Verify directly via pagemaster_lib::db::Database::open
    let db = Database::open(&db_file).unwrap();
    let loaded = db.get_book(&book_id).unwrap();
    assert_eq!(loaded.book.title, "Synthetic Rocket");
    assert_eq!(loaded.book.author, "Ada Script");
    assert_eq!(loaded.book.cover_alt, "Orange synthetic cover square");
    assert!(db.read_cover_image_bytes(&book_id).unwrap().is_some());
    assert_eq!(loaded.pages.len(), 5);
    assert_eq!(loaded.pages[0].id, p1_id);
    assert_eq!(loaded.pages[0].caption, "Launch pad plate");
    assert_eq!(loaded.pages[0].image_alt, "Blue synthetic rocket square");
    assert!(db.read_page_image_bytes(&book_id, &p1_id).unwrap().is_some());
    assert_eq!(loaded.pages[2].id, added_id);
    assert_eq!(loaded.pages[2].layout, "side-by-side");
    assert_eq!(loaded.pages[2].text_align, "center");
    assert_eq!(loaded.pages[2].font_size, "lg");
}

#[test]
fn import_epub_and_backup_roundtrip_and_data_dir_env() {
    let dir = tempfile::tempdir().unwrap();
    let epub_src = dir.path().join("synthetic.epub");
    build_synthetic_epub(&epub_src);

    // Use PAGEMASTER_DATA_DIR to verify <dir>/app-data/pagemaster.db GUI parity
    let data_root = dir.path().join("gui-parity-root");

    // 1. Dry-run import --epub
    let dry_imp = run_cli(
        &[
            "--dry-run",
            "import",
            "--epub",
            epub_src.to_str().unwrap(),
            "--json",
        ],
        &[("PAGEMASTER_DATA_DIR", &data_root)],
    );
    assert_eq!(dry_imp.status.code(), Some(0));
    let expected_db = db_path(&data_root.join("app-data"));
    assert!(!expected_db.exists(), "--dry-run import must not create DB");

    // Review CLI and desktop must start with the same empty shelf.
    let first_list = run_cli(&["list", "--json"], &[("PAGEMASTER_DATA_DIR", &data_root)]);
    assert_eq!(first_list.status.code(), Some(0));
    assert_eq!(parse_json_stdout(&first_list)["data"]["count"], 0);

    // 2. Real import --epub into PAGEMASTER_DATA_DIR
    let imp_epub = run_cli(
        &[
            "import",
            "--epub",
            epub_src.to_str().unwrap(),
            "--title",
            "River Override Title",
            "--json",
        ],
        &[("PAGEMASTER_DATA_DIR", &data_root)],
    );
    assert_eq!(imp_epub.status.code(), Some(0));
    let imp_json = parse_json_stdout(&imp_epub);
    let epub_book_id = imp_json["data"]["book"]["id"].as_str().unwrap().to_string();
    assert_eq!(imp_json["data"]["book"]["title"], "River Override Title");
    assert_eq!(imp_json["data"]["report"]["checklist"]["has_cover"], true);
    assert!(expected_db.is_file(), "PAGEMASTER_DATA_DIR must write <root>/app-data/pagemaster.db");
    let imported_list = run_cli(&["list", "--json"], &[("PAGEMASTER_DATA_DIR", &data_root)]);
    assert_eq!(imported_list.status.code(), Some(0));
    assert_eq!(parse_json_stdout(&imported_list)["data"]["count"], 1);

    // 3. Export backup from that book, then import into a second temp DB twice (collision-safe idempotency)
    let bak_file = dir.path().join("river.pagemaster");
    let exp_bak = run_cli(
        &[
            "export-backup",
            &epub_book_id,
            "--out",
            bak_file.to_str().unwrap(),
            "--json",
        ],
        &[("PAGEMASTER_DATA_DIR", &data_root)],
    );
    assert_eq!(exp_bak.status.code(), Some(0));

    let db2 = dir.path().join("restore.db");
    let db2_str = db2.to_str().unwrap();

    let res1 = run_cli(
        &["--db", db2_str, "import", "--backup", bak_file.to_str().unwrap(), "--json"],
        &[],
    );
    assert_eq!(res1.status.code(), Some(0));
    let res1_json = parse_json_stdout(&res1);
    let id1 = res1_json["data"]["book"]["id"].as_str().unwrap().to_string();
    assert_eq!(id1, epub_book_id, "first restore preserves original book ID");

    let res2 = run_cli(
        &["--db", db2_str, "import", "--backup", bak_file.to_str().unwrap(), "--json"],
        &[],
    );
    assert_eq!(res2.status.code(), Some(0));
    let res2_json = parse_json_stdout(&res2);
    let id2 = res2_json["data"]["book"]["id"].as_str().unwrap().to_string();
    assert_ne!(id2, id1, "second import remaps colliding book ID cleanly");

    let opened2 = Database::open(&db2).unwrap();
    let b1 = opened2.get_book(&id1).unwrap();
    let b2 = opened2.get_book(&id2).unwrap();
    assert_eq!(b1.book.title, "River Override Title");
    assert_eq!(b2.book.title, "River Override Title");
    assert!(opened2.read_cover_image_bytes(&id1).unwrap().is_some());
    assert!(opened2.read_cover_image_bytes(&id2).unwrap().is_some());
}


#[test]
fn private_backup_cli_requires_explicit_unencrypted_consent_and_restores_scope() {
    use pagemaster_lib::db::{CreatePrivateEditionInput,compute_master_revision};
    use pagemaster_lib::models::{NewBookInput,SavePageInput,TRIM_SQUARE_8X8};
    let tmp=tempfile::tempdir().unwrap();
    let src=tmp.path().join("source");fs::create_dir(&src).unwrap();
    let source_db=db_path(&src);
    let db=Database::open_empty_review(&source_db).unwrap();
    let master=db.create_book(&NewBookInput{title:"Synthetic private template".into(),author:"QA".into(),age_band:"4-7".into(),page_count:4,trim:TRIM_SQUARE_8X8.into()}).unwrap();
    for p in &master.pages{
        db.save_page(&SavePageInput{id:master.book.id.clone(),page_id:p.id.clone(),original_text:p.text.clone(),text:"A synthetic page.".into(),text_align:p.text_align.clone(),font_size:p.font_size.clone(),layout:p.layout.clone(),image_alt:String::new(),caption:String::new(),image_fit:p.image_fit.clone()}).unwrap();
    }
    let master=db.get_book(&master.book.id).unwrap();
    let ed=db.create_private_edition(&CreatePrivateEditionInput{master_book_id:master.book.id.clone(),expected_master_revision:compute_master_revision(&master.book,&master.pages),edition_title:"Synthetic private copy".into(),slot_values:Default::default(),dedication_note:None,art_profile:None,affected_scene_targets:vec![]}).unwrap().edition;
    drop(db);
    let backup=tmp.path().join("private.pagemaster");let db_arg=source_db.to_str().unwrap();let file=backup.to_str().unwrap();
    let denied=run_cli(&["--json","--db",db_arg,"export-backup",&ed.book.id,"--out",file],&[]);
    assert_eq!(denied.status.code(),Some(4));assert!(!backup.exists());
    let allowed=run_cli(&["--json","--db",db_arg,"export-backup",&ed.book.id,"--out",file,"--allow-private-unencrypted"],&[]);
    assert!(allowed.status.success());assert_eq!(parse_json_stdout(&allowed)["data"]["private_unencrypted"],true);
    let frozen=fs::read(&backup).unwrap();
    let duplicate=run_cli(&["--json","--db",db_arg,"export-backup",&ed.book.id,"--out",file,"--allow-private-unencrypted"],&[]);
    assert_eq!(duplicate.status.code(),Some(4));assert_eq!(fs::read(&backup).unwrap(),frozen);
    let restored_dir=tmp.path().join("restored");fs::create_dir(&restored_dir).unwrap();
    let restored_db=db_path(&restored_dir);let restored=Database::open_empty_review(&restored_db).unwrap();
    let copied=pagemaster_lib::import_book_backup_from_path(&restored,&backup).unwrap();
    assert_ne!(copied.book.id,ed.book.id);assert_eq!(copied.pages.len(),4);
    let meta=restored.get_private_edition_meta(&copied.book.id).unwrap().unwrap();
    assert_eq!(meta.scope,"local-private");assert!(!meta.publication_allowed);
    assert_eq!(meta.master_book_id,master.book.id);
    assert!(restored.require_portable_export_allowed(&copied.book.id).is_err());
}


#[cfg(windows)]
#[test]
fn offline_pack_cli_explicit_identity_dry_run_import_and_duplicate_refusal(){
    use pagemaster_lib::models::{NewBookInput,TRIM_SQUARE_8X8};
    let tmp=tempfile::tempdir().unwrap();
    // The CLI requires ordinary absolute paths, without aliases or device prefixes.
    let full = tmp.path().canonicalize().unwrap();
    let long = full.to_str().unwrap();
    let profile = Path::new(long.strip_prefix(r"\\?\").unwrap_or(long));
    let src=profile.join("source");fs::create_dir(&src).unwrap();
    let db=Database::open_empty_review(&db_path(&src)).unwrap();
    let book=db.create_book(&NewBookInput{title:"Synthetic pack CLI".into(),author:"QA".into(),age_band:"4-7".into(),page_count:4,trim:TRIM_SQUARE_8X8.into()}).unwrap();
    for page in &book.pages {
        db.save_page(&pagemaster_lib::models::SavePageInput {
            id: book.book.id.clone(),
            page_id: page.id.clone(),
            original_text: page.text.clone(),
            text: "One exact local test page.".into(),
            text_align: page.text_align.clone(),
            font_size: page.font_size.clone(),
            layout: page.layout.clone(),
            image_alt: String::new(),
            caption: String::new(),
            image_fit: page.image_fit.clone(),
        }).unwrap();
    }
    let book=db.get_book(&book.book.id).unwrap();
    let archive=profile.join("edition.pagemaster");
    pagemaster_lib::export_book_backup_to_path(&db,&book,&archive).unwrap();
    let bytes=fs::read(&archive).unwrap();
    let desc=profile.join("descriptor.json");
    fs::write(&desc,serde_json::to_vec(&serde_json::json!({
        "format":"pagemaster-offline-pack","version":1,"edition_id":book.book.id,"title":book.book.title,
        "archive_bytes":bytes.len(),"archive_sha256":pagemaster_lib::studio::sha256_hex(&bytes),
        "access":"owner-private","download_path":"/api/books/qa-pack/download"
    })).unwrap()).unwrap();
    let target=profile.join("target");fs::create_dir(&target).unwrap();
    let dest=db_path(&target);
    let d=dest.to_str().unwrap();let a=archive.to_str().unwrap();let p=desc.to_str().unwrap();
    let dry=run_cli(&["--json","--dry-run","--db",d,"import-offline-pack","--descriptor",p,"--archive",a],&[]);
    assert!(dry.status.success());assert!(!dest.exists());
    let value=parse_json_stdout(&dry);assert_eq!(value["data"]["inspection"]["archive_identity_verified"],true);assert_eq!(value["data"]["inspection"]["content_import_validation_pending"],true);
    drop(Database::open_empty_review(&dest).unwrap());
    let imported=run_cli(&["--json","--db",d,"import-offline-pack","--descriptor",p,"--archive",a],&[]);
    assert!(imported.status.success());let value=parse_json_stdout(&imported);assert_eq!(value["data"]["publication_clearance"],false);
    let id=value["data"]["book"]["id"].as_str().unwrap().to_string();
    assert_ne!(id,book.book.id);
    let duplicate=run_cli(&["--json","--db",d,"import-offline-pack","--descriptor",p,"--archive",a],&[]);
    assert_eq!(duplicate.status.code(),Some(4));
    let target_db=Database::open_empty_review(&dest).unwrap();
    assert_eq!(target_db.list_books().unwrap().len(),1);
    assert_eq!(target_db.get_book(&id).unwrap().pages[0].text,"One exact local test page.");
    assert!(target_db.require_portable_export_allowed(&id).is_err());
    assert_eq!(fs::read(&archive).unwrap(),bytes);
}
