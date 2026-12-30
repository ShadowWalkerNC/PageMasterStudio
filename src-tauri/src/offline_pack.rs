//! Explicit local import of a downloaded PageMaster server pack.
//! A descriptor binds bytes, edition and title; it is NOT a signature or a
//! publication-rights grant. The native app neither fetches URLs nor syncs data.
use crate::{backup,db::Database,models::BookWithPages,publication,studio};
use serde::{Deserialize,Serialize};

pub(crate) const DESCRIPTOR_LIMIT:u64=16*1024;
#[derive(Debug,Clone,PartialEq,Serialize,Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PackDescriptor {
    pub format:String,
    pub version:u8,
    pub edition_id:String,
    pub title:String,
    pub archive_bytes:u64,
    pub archive_sha256:String,
    pub access:String,
    pub download_path:String,
}
#[derive(Debug,Clone,PartialEq,Serialize)]
pub(crate) struct PackReceipt {
    pub source_edition_id:String,
    pub archive_sha256:String,
    pub archive_bytes:u64,
    pub claimed_access:String,
}
fn sha_valid(s:&str)->bool{s.len()==64 && s.bytes().all(|b|b.is_ascii_digit()||matches!(b,b'a'..=b'f'))}
impl PackDescriptor {
    pub(crate) fn validate(&self)->Result<(),String>{
        if self.format!="pagemaster-offline-pack" || self.version!=1 ||
            !crate::db::is_safe_id(&self.edition_id) ||
            self.title.trim()!=self.title || self.title.is_empty() ||
            self.title.chars().count()>crate::models::TITLE_MAX_CHARS ||
            self.title.chars().any(char::is_control) || publication::contains_markup(&self.title) ||
            self.archive_bytes==0 || self.archive_bytes>backup::MAX_ARCHIVE_BYTES as u64 ||
            !sha_valid(&self.archive_sha256) ||
            !matches!(self.access.as_str(),"owner-private"|"rights-cleared"){
            return Err("Invalid offline pack descriptor identity, title, size or access.".into());
        }
        let slug=self.download_path.strip_prefix("/api/books/").and_then(|p|p.strip_suffix("/download"))
            .ok_or("Pack download path must be a relative PageMaster book route")?;
        if slug.is_empty()||slug.len()>160||!slug.bytes().all(|b|b.is_ascii_lowercase()||b.is_ascii_digit()||b==b'-'||b==b'_'){
            return Err("Invalid pack download route.".into());
        }
        Ok(())
    }
    pub(crate) fn decode(bytes:&[u8])->Result<Self,String>{
        if bytes.is_empty()||bytes.len() as u64>DESCRIPTOR_LIMIT{return Err("Offline pack descriptor exceeds its 16 KiB bound.".into());}
        let descriptor:Self=serde_json::from_slice(bytes).map_err(|_|"Invalid offline pack descriptor JSON")?;
        descriptor.validate()?;Ok(descriptor)
    }
    pub(crate) fn verify_archive(&self,bytes:&[u8])->Result<(),String>{
        self.validate()?;
        if self.archive_bytes!=bytes.len() as u64 || self.archive_sha256!=studio::sha256_hex(bytes){
            return Err("Selected archive does not match the exact pack size and SHA-256. Download the matching edition again.".into());
        }
        if !bytes.starts_with(b"PK\x03\x04"){return Err("Offline pack must be a .pagemaster ZIP archive.".into());}
        Ok(())
    }
}
pub(crate) fn import_pack(db:&Database,descriptor:&PackDescriptor,bytes:&[u8])->Result<BookWithPages,String>{
    backup::import_verified_pack_from_bytes(db,descriptor,bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{backup::encode_backup,models::{NewBookInput,TRIM_SQUARE_8X8}};
    fn source()->(tempfile::TempDir,Database,Vec<u8>,PackDescriptor){
        let temp=tempfile::tempdir().unwrap();let db=Database::open_empty_review(&temp.path().join("pagemaster.db")).unwrap();
        let book=db.create_book(&NewBookInput{title:"Synthetic offline pack".into(),author:"QA".into(),age_band:"4-7".into(),page_count:4,trim:TRIM_SQUARE_8X8.into()}).unwrap();
        for page in &book.pages{db.save_page_text(&book.book.id,&page.id,"","Original fictional pack page.").unwrap();}
        // Genuine decodable synthetic image and bounded PCM fixture; no model,
        // user artwork, or claimed generated speech.
        let png=temp.path().join("original.png");
        image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(2,2,image::Rgba([25,50,75,255]))).save_with_format(&png,image::ImageFormat::Png).unwrap();
        db.set_cover_image(&book.book.id,&png).unwrap();db.set_page_image(&book.book.id,&book.pages[0].id,&png).unwrap();
        let frames=2400u32;let size=frames*2;let mut wav=Vec::new();
        wav.extend_from_slice(b"RIFF");wav.extend_from_slice(&(36+size).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&24000u32.to_le_bytes());wav.extend_from_slice(&48000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");wav.extend_from_slice(&size.to_le_bytes());wav.resize(44+size as usize,1);
        db.set_page_audio_bytes(&book.book.id,&book.pages[0].id,&wav).unwrap();
        let book=db.get_book(&book.book.id).unwrap();let bytes=encode_backup(&db,&book).unwrap();
        let desc=PackDescriptor{format:"pagemaster-offline-pack".into(),version:1,edition_id:book.book.id,title:book.book.title,archive_bytes:bytes.len() as u64,archive_sha256:studio::sha256_hex(&bytes),access:"owner-private".into(),download_path:"/api/books/synthetic-qa/download".into()};
        (temp,db,bytes,desc)
    }
    #[test]
    fn offline_pack_exact_import_restart_dedupe_and_no_rights_elevation(){
        let (_source,src,bytes,desc)=source();
        let temp=tempfile::tempdir().unwrap();let path=temp.path().join("pagemaster.db");
        let dst=Database::open_empty_review(&path).unwrap();
        let imported=import_pack(&dst,&desc,&bytes).unwrap();
        assert_ne!(imported.book.id,desc.edition_id);assert_eq!(imported.book.title,desc.title);assert_eq!(imported.pages.len(),4);
        let receipt=dst.get_offline_pack_receipt(&imported.book.id).unwrap().unwrap();
        assert_eq!(receipt.source_edition_id,desc.edition_id);assert_eq!(receipt.archive_sha256,desc.archive_sha256);
        let source_book=src.get_book(&desc.edition_id).unwrap();
        assert_eq!(src.read_cover_image_bytes(&source_book.book.id).unwrap(),dst.read_cover_image_bytes(&imported.book.id).unwrap());
        assert_eq!(src.read_page_image_bytes(&source_book.book.id,&source_book.pages[0].id).unwrap(),dst.read_page_image_bytes(&imported.book.id,&imported.pages[0].id).unwrap());
        assert_eq!(src.read_page_audio_bytes(&source_book.book.id,&source_book.pages[0].id).unwrap(),dst.read_page_audio_bytes(&imported.book.id,&imported.pages[0].id).unwrap());
        assert!(dst.require_portable_export_allowed(&imported.book.id).is_err());
        assert!(dst.require_backup_export_allowed(&imported.book.id).is_err());
        assert!(dst.save_studio_config(&crate::studio::SaveIllustrationSettingsInput{
            id:imported.book.id.clone(),enabled:false,provider:"disabled".into(),model:String::new(),character_sheet:String::new(),default_rights:"author-original".into(),content_notice:String::new()
        }).is_err());
        assert!(import_pack(&dst,&desc,&bytes).unwrap_err().contains("already"));
        assert_eq!(dst.list_books().unwrap().len(),1);
        let mut false_claim=desc.clone();false_claim.access="rights-cleared".into();
        assert!(import_pack(&dst,&false_claim,&bytes).is_err());
        assert_eq!(dst.list_books().unwrap().len(),1);
        drop(dst);
        let dst=Database::open_empty_review(&path).unwrap();
        assert_eq!(dst.get_offline_pack_receipt(&imported.book.id).unwrap().unwrap(),receipt);
        assert_eq!(dst.get_book(&imported.book.id).unwrap().pages[0].text,"Original fictional pack page.");
        assert!(dst.require_portable_export_allowed(&imported.book.id).is_err());
        assert_eq!(src.list_books().unwrap().len(),1);
    }
    #[test]
    fn offline_pack_descriptor_and_archive_tamper_have_no_side_effects(){
        let (_source,src,bytes,desc)=source();let temp=tempfile::tempdir().unwrap();
        let dst=Database::open_empty_review(&temp.path().join("pagemaster.db")).unwrap();
        let encoded=serde_json::to_vec(&desc).unwrap();assert_eq!(PackDescriptor::decode(&encoded).unwrap(),desc);
        let mut unknown=serde_json::to_value(&desc).unwrap();unknown["token"]=serde_json::json!("not accepted");
        assert!(PackDescriptor::decode(&serde_json::to_vec(&unknown).unwrap()).is_err());
        for path in ["https://wrong.example/api/books/a/download","/api/books/../download","/api/books/a/download?pin=secret","/api/books/a%2Fb/download"]{
            let mut bad=desc.clone();bad.download_path=path.into();assert!(bad.validate().is_err());
        }
        let mut bad=desc.clone();bad.title="Other title".into();assert!(import_pack(&dst,&bad,&bytes).is_err());
        let mut bad=desc.clone();bad.edition_id="other-id".into();assert!(import_pack(&dst,&bad,&bytes).is_err());
        let mut bad=desc.clone();bad.archive_bytes+=1;assert!(import_pack(&dst,&bad,&bytes).is_err());
        let mut wrong=bytes.clone();let last=wrong.len()-1;wrong[last]^=1;assert!(import_pack(&dst,&desc,&wrong).is_err());
        let source_book=src.get_book(&desc.edition_id).unwrap();
        let private=src.create_private_edition(&crate::db::CreatePrivateEditionInput{
            master_book_id:source_book.book.id.clone(),expected_master_revision:crate::db::compute_master_revision(&source_book.book,&source_book.pages),
            edition_title:"Synthetic local private edition".into(),slot_values:Default::default(),dedication_note:None,art_profile:None,affected_scene_targets:vec![]
        }).unwrap().edition;
        let private_bytes=encode_backup(&src,&private).unwrap();
        let private_desc=PackDescriptor{edition_id:private.book.id,title:private.book.title,archive_bytes:private_bytes.len() as u64,
            archive_sha256:studio::sha256_hex(&private_bytes),..desc.clone()};
        assert!(import_pack(&dst,&private_desc,&private_bytes).is_err());
        assert!(dst.list_books().unwrap().is_empty());
        assert!(!temp.path().join("assets").exists());
    }
}
