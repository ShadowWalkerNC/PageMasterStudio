<script lang="ts">
  import { invoke } from "@tauri-apps/api/core";
  import { onMount } from "svelte";
  import type { Book,BookWithPages } from "../types";
  import {REFERENCE_ROLES,isReferenceRole,referenceReplacementRequired,type ReferenceRole} from "../referenceRoles";
  type Asset = { id:string; role:string; label:string; metadata:string; provenance:string; bytes_len:number };
  let {
    onBack,
    backLabel = "← Bookshelf",
    initialBookId = "",
    initialPageId = null,
    initialReferenceMode = false,
  }: {
    onBack: () => void;
    backLabel?: string;
    initialBookId?: string;
    initialPageId?: string | null;
    initialReferenceMode?: boolean;
  } = $props();
  const roles = ["cover","page","character","avatar","scenery","scene"];
  let records = $state<Asset[]>([]);
  let thumbs = $state<Record<string,string>>({});
  let page = $state(0);
  let role = $state("page");
  let label = $state("");
  let metadata = $state("");
  let selected = $state<string|null>(null);
  let busy = $state(false);
  let error = $state("");
  let notice = $state("");
  type Target = {book_id:string;page_id:string|null;revision:string;current_image:string|null;assignment:{sha256:string;label:string;role:string;source_note:string;provenance:string}|null};
  let targetAsset=$state<Asset|null>(null);
  let books=$state<Book[]>([]);
  let bookChoice=$state("");
  let pageChoice=$state("");
  let targetBook=$state<BookWithPages|null>(null);
  let target=$state<Target|null>(null);
  let replacement=$state(false);
  type SceneReference = {asset_id:string;sha256:string;role:ReferenceRole;label:string;source_note:string;provenance:string};
  type SceneBoard = {target:Target;revision:string;slots:SceneReference[]};
  let referenceMode=$state(false);
  let board=$state<SceneBoard|null>(null);
  let boardThumbs=$state<Record<string,string|null>>({});
  let confirmRemoveRole=$state<ReferenceRole|null>(null);
  let replacementRequired=$derived(referenceReplacementRequired(board?.slots.find(slot=>slot.role===targetAsset?.role),targetAsset?.id??""));
  const NO_DESTINATION="__choose_destination__";
  let targetGeneration=0;
  let generation=0;
  function targetCurrent(token:number){return mounted&&token===targetGeneration;}
  function requireDestination(){
    pageChoice=NO_DESTINATION;
    target=null;board=null;boardThumbs={};replacement=false;confirmRemoveRole=null;
    notice="Selected page was not found; choose a destination explicitly.";
  }
  let mounted=false;
  let visible = $derived(records.slice(page*12,page*12+12));
  async function loadThumbs() {
    if(!mounted)return;
    const token=++generation;
    thumbs={};
    for(const asset of visible) {
      try {
        const uri=await invoke<string>("thumbnail_review_artwork",{id:asset.id});
        if(!mounted||token!==generation)return;
        thumbs={...thumbs,[asset.id]:uri};
      } catch(e) {
        if(!mounted||token!==generation)return;
        error="Some artwork previews could not be opened.";
      }
    }
  }
  async function refresh(showAssetId?:string) {
    if(!mounted)return;
    const next=await invoke<Asset[]>("list_review_artwork");
    if(!mounted)return;
    records=next;
    const index=showAssetId ? records.findIndex(item=>item.id===showAssetId) : -1;
    if(index>=0) page=Math.floor(index/12);
    else if(page*12>=records.length) page=0;
    await loadThumbs();
  }
  onMount(()=>{
    mounted=true;
    void (async()=>{
      busy=true;
      try{
        await refresh();
        if(!mounted||!initialBookId)return;
        referenceMode=initialReferenceMode;
        const availableBooks=(await invoke<Book[]>("list_books")).filter(book=>!book.is_sample);
        if(!mounted)return;
        books=availableBooks;
        if(!books.some(book=>book.id===initialBookId)){
          error="Could not pre-select that book in the artwork library. Choose an editable book below.";
          return;
        }
        bookChoice=initialBookId;
        const freshBook=await invoke<BookWithPages>("get_book",{id:initialBookId});
        if(!mounted)return;
        if(freshBook.book.id!==initialBookId)throw new Error("Book did not match the selected destination.");
        targetBook=freshBook;
        if(initialPageId && targetBook.pages.some(p=>p.id===initialPageId)){
          pageChoice=initialPageId;
          await fetchTarget(initialBookId,initialPageId);
        }else if(initialPageId){
          requireDestination();
        }else{
          pageChoice="";
          await fetchTarget(initialBookId,null);
        }
      }catch(e){
        if(mounted)error=String(e);
      }finally{
        if(mounted)busy=false;
      }
    })();
    return()=>{mounted=false;generation++;targetGeneration++;};
  });
  async function importImage() {
    if(!mounted||busy)return;
    busy=true;error="";notice="";
    try {
      const requested={role,label,metadata};
      const record=await invoke<Asset|null>("import_review_artwork",requested);
      // The native import may have completed after navigation. Do not cancel
      // or delete it; only the detached view's completion work is suppressed.
      if(!mounted)return;
      if(record){
        // Exact-hash import is idempotent and returns the existing record without
        // changing role or metadata. Do not claim a new asset or a silent retag.
        const alreadyPresent=records.some(item=>item.id===record.id)
          || record.role!==requested.role || record.label!==requested.label
          || record.metadata!==requested.metadata;
        notice=alreadyPresent
          ? `Already in artwork library: ${record.label} (${record.role}). Existing ID: ${record.id}. Existing role and source details were kept. Choose existing artwork or select a different image. Rights remain unverified.`
          : `Artwork available in library: ${record.label} (${record.role}). Rights remain unverified.`;
        label="";metadata="";
        await refresh(record.id);
      }
    }catch(e){if(mounted)error=String(e);}finally{if(mounted)busy=false;}
  }
  function edit(asset:Asset) {selected=asset.id;label=asset.label;metadata=asset.metadata;}
  async function saveEdit() {
    if(!selected)return;
    busy=true;error="";notice="";
    try {await invoke("edit_review_artwork",{id:selected,label,metadata});selected=null;label="";metadata="";notice="Artwork details saved.";await refresh();}
    catch(e){error=String(e);}finally{busy=false;}
  }
  async function chooseTarget(asset:Asset|null,asReference=false) {
    if(asReference&&asset&&!isReferenceRole(asset.role)){error="Choose a character, avatar, scenery or scene reference.";return;}
    if(!mounted||busy)return;
    const prevBookId=bookChoice;
    const prevPageId=pageChoice;
    const token=++targetGeneration;
    busy=true;error="";notice="";targetAsset=asset;referenceMode=asReference;target=null;board=null;targetBook=null;bookChoice="";pageChoice="";replacement=false;confirmRemoveRole=null;boardThumbs={};
    try {
      const availableBooks=(await invoke<Book[]>("list_books")).filter(book=>!book.is_sample);
      if(!targetCurrent(token))return;
      books=availableBooks;
      if(prevBookId && books.some(book=>book.id===prevBookId)){
        const freshBook=await invoke<BookWithPages>("get_book",{id:prevBookId});
        if(!targetCurrent(token))return;
        if(freshBook.book.id!==prevBookId)throw new Error("Book did not match the selected destination.");
        bookChoice=prevBookId;targetBook=freshBook;
        if(prevPageId===NO_DESTINATION || (prevPageId&&!freshBook.pages.some(p=>p.id===prevPageId))){
          requireDestination();return;
        }
        pageChoice=prevPageId;
        await fetchTarget(bookChoice,pageChoice||null);
      }else if(prevBookId){
        error="The selected book is no longer available. Choose an editable book.";
      }
    }
    catch(e){if(mounted)error=String(e);}finally{if(mounted)busy=false;}
  }
  async function loadBoardThumbs(token=targetGeneration){
    if(!targetCurrent(token))return;
    boardThumbs={};
    for(const slot of board?.slots??[]){
      if(!targetCurrent(token))return;
      try{
        // Restored references are attached to this book even when their source
        // gallery is absent. Legacy references can still use the local gallery.
        const uri=await invoke<string>("thumbnail_review_artwork",{id:slot.asset_id}).catch(async()=>{
          if(!targetCurrent(token)||!board)return null;
          return invoke<string>("thumbnail_attached_reference",{bookId:board.target.book_id,assetId:slot.asset_id});
        });
        if(!targetCurrent(token))return;
        boardThumbs={...boardThumbs,[slot.asset_id]:uri};
      }catch{
        if(!targetCurrent(token))return;
        boardThumbs={...boardThumbs,[slot.asset_id]:null};
      }
    }
  }
  async function fetchTarget(bookId:string,pageId:string|null){
    if(!mounted||!bookId||pageId===NO_DESTINATION)return;
    const token=++targetGeneration;
    if(referenceMode){
      const next=await invoke<SceneBoard>("review_scene_reference_board",{bookId,pageId});
      if(!targetCurrent(token))return;
      if(next.target.book_id!==bookId || next.target.page_id!==pageId){board=null;throw new Error("Reference target did not match the selected book/page.");}
      board=next;
      await loadBoardThumbs(token);
    }else{
      const next=await invoke<Target>("review_artwork_target",{bookId,pageId});
      if(!targetCurrent(token))return;
      if(next.book_id!==bookId||next.page_id!==pageId){target=null;throw new Error("Artwork target did not match the selected book/page.");}
      target=next;
    }
  }
  async function loadBook(id:string){
    if(!mounted||busy)return;
    const token=++targetGeneration;
    busy=true;error="";notice="";target=null;board=null;targetBook=null;bookChoice=id;pageChoice="";replacement=false;confirmRemoveRole=null;boardThumbs={};
    try {
      if(!id)return;
      const freshBook=await invoke<BookWithPages>("get_book",{id});
      if(!targetCurrent(token))return;
      if(freshBook.book.id!==id)throw new Error("Book did not match the selected destination.");
      targetBook=freshBook;
      await fetchTarget(id,null);
    } catch(e){if(mounted)error=String(e);}finally{if(mounted)busy=false;}
  }
  async function loadTarget(id:string){
    if(!mounted||busy||id===NO_DESTINATION)return;
    busy=true;error="";notice="";pageChoice=id;replacement=false;target=null;board=null;confirmRemoveRole=null;boardThumbs={};
    try {
      if(id&&!targetBook?.pages.some(p=>p.id===id)){requireDestination();return;}
      await fetchTarget(bookChoice,id||null);
    }
    catch(e){if(mounted)error=String(e);}finally{if(mounted)busy=false;}
  }
  async function assignTarget(){
    if(!mounted||busy||referenceMode||!targetAsset||!target||target.current_image&&!replacement)return;
    busy=true;error="";notice="";
    try {
      const next=await invoke<Target>("assign_gallery_artwork",{assetId:targetAsset.id,expected:target,replace:replacement});
      if(!mounted)return;
      if(next.book_id!==bookChoice||next.page_id!==(pageChoice||null))throw new Error("Artwork assignment target did not match.");
      target=next;
      notice="Artwork assigned. Source provenance saved privately. Rights remain unverified.";
      replacement=false;
    }catch(e){error=String(e);target=null;replacement=false;}
    finally{busy=false;}
  }
  async function saveReference(){
    if(!mounted||busy||!referenceMode||!board||!targetAsset||!isReferenceRole(targetAsset.role)||(replacementRequired&&!replacement))return;
    busy=true;error="";notice="";
    try{
      const next=await invoke<SceneBoard>("save_scene_reference",{assetId:targetAsset.id,expected:board,replace:replacement});
      if(!mounted)return;
      if(next.target.book_id!==bookChoice||next.target.page_id!==(pageChoice||null)){throw new Error("Saved reference target did not match.");}
      board=next;replacement=false;confirmRemoveRole=null;
      notice="Reference saved locally. It is not generated artwork and does not change the book illustration.";
      await loadBoardThumbs();
    }catch(e){error=String(e);board=null;replacement=false;}
    finally{busy=false;}
  }
  async function removeReference(role:ReferenceRole){
    if(!mounted||busy||!board||confirmRemoveRole!==role)return;
    busy=true;error="";notice="";
    try{
      const next=await invoke<SceneBoard>("remove_scene_reference",{expected:board,role,confirm:true});
      if(!mounted)return;
      if(next.target.book_id!==bookChoice||next.target.page_id!==(pageChoice||null)){throw new Error("Reference removal target did not match.");}
      board=next;confirmRemoveRole=null;
      notice="Reference removed from this target. Original artwork remains in your library.";
      await loadBoardThumbs();
    }catch(e){error=String(e);board=null;confirmRemoveRole=null;}
    finally{busy=false;}
  }
  function closeTarget(){
    targetGeneration++;targetAsset=null;referenceMode=false;board=null;target=null;targetBook=null;replacement=false;confirmRemoveRole=null;boardThumbs={};
  }
  async function changePage(delta:number) {page+=delta;busy=true;await loadThumbs();busy=false;}
</script>
<section class="art-library">
  <header class="artwork-header">
    <div class="artwork-header-main">
      <button type="button" class="btn btn-secondary" onclick={onBack}>{backLabel}</button>
      <div>
        <h1>Illustrations library</h1>
        <p class="artwork-subtitle">Real local artwork and reference assets. Imported files stay private; their rights remain unverified.</p>
      </div>
    </div>
    <div class="artwork-header-actions">
      <button type="button" class="btn btn-secondary" disabled={busy} onclick={()=>chooseTarget(null,true)}>View scene references</button>
    </div>
  </header>
  <p class="hint artwork-import-note">Choose a local original with the native file picker (PNG, JPEG or WebP, up to 10 MiB). Isolated review stays confined to its own files folder.</p>
  {#if error}<p role="alert" class="error artwork-alert">{error}</p>{/if}
  {#if notice}<p role="status" class="artwork-notice">{notice}</p>{/if}
  {#if targetAsset || referenceMode}
    <fieldset class="artwork-target-panel" disabled={busy}>
      <legend>{referenceMode ? "Scene reference board" : "Use artwork in book"}</legend>
      {#if targetAsset}<p class="artwork-selected-summary">Selected asset: {targetAsset.label} ({targetAsset.role})</p>{/if}
      {#if referenceMode}<p class="hint">Attach existing local character, avatar, scenery or scene artwork as a reference. This does not generate artwork, rewrite text or replace the printed illustration.</p>{/if}
      {#if !books.length}
        <p>No editable books are available. Return to the bookshelf to import or create a real book.</p>
      {:else}
        <div class="artwork-target-controls">
          <label>Book <select value={bookChoice} onchange={event=>loadBook(event.currentTarget.value)}>
            <option value="">Choose a book</option>
            {#each books as book}<option value={book.id}>{book.title}</option>{/each}
          </select></label>
          {#if targetBook}
            <label>Destination <select value={pageChoice} onchange={event=>loadTarget(event.currentTarget.value)}>
              {#if pageChoice===NO_DESTINATION}<option value={NO_DESTINATION} disabled>Choose a destination</option>{/if}
              <option value="">Book cover</option>
              {#each targetBook.pages as page}<option value={page.id}>Page {page.position}</option>{/each}
            </select></label>
            <button type="button" class="btn btn-secondary" disabled={pageChoice===NO_DESTINATION} onclick={()=>loadTarget(pageChoice)}>Refresh destination</button>
          {/if}
        </div>
        {#if referenceMode && board}
          <div class="reference-board">
            <h3>Saved scene references ({board.slots.length}/4)</h3>
            {#each REFERENCE_ROLES as refRole}
              {@const slot=board.slots.find(item=>item.role===refRole)}
              <article class="reference-slot-card">
                <h4>{refRole}</h4>
                {#if slot}
                  {#if boardThumbs[slot.asset_id]}<img src={boardThumbs[slot.asset_id]} alt={slot.label} onerror={()=>{boardThumbs={...boardThumbs,[slot.asset_id]:null};}} />
                  {:else}<p>Reference image unavailable. Refresh, replace or remove this reference.</p>{/if}
                  <p>{slot.label} · {slot.provenance}</p>
                  {#if slot.source_note}<p>{slot.source_note}</p>{/if}
                  {#if confirmRemoveRole===refRole}
                    <p>Remove this reference only? Original artwork stays in the library.</p>
                    <div class="artwork-card-actions">
                      <button type="button" class="btn btn-danger" onclick={()=>removeReference(refRole)}>Confirm remove {refRole} reference</button>
                      <button type="button" class="btn btn-secondary" onclick={()=>{confirmRemoveRole=null}}>Cancel removal</button>
                    </div>
                  {:else}<button type="button" class="btn btn-secondary" onclick={()=>{confirmRemoveRole=refRole}}>Remove {refRole} reference</button>{/if}
                {:else}<p>No {refRole} reference saved.</p>{/if}
              </article>
            {/each}
          </div>
          {#if targetAsset}
            {#if replacementRequired}<label class="replace-confirm"><input type="checkbox" bind:checked={replacement} /> Replace existing {targetAsset.role} reference</label>{/if}
            <div class="artwork-target-actions">
              <button type="button" class="btn btn-primary" disabled={replacementRequired&&!replacement} onclick={saveReference}>Save selected scene reference</button>
            </div>
          {:else}<p>Choose "Use as reference" on a role-tagged artwork card below to add or replace a reference.</p>{/if}
        {/if}
        {#if target}
          {#if target.current_image}
            <label class="replace-confirm"><input type="checkbox" bind:checked={replacement} /> Replace existing artwork on this destination</label>
          {:else}<p>This destination has no artwork.</p>{/if}
          {#if target.assignment}
            <p>Current assigned source: {target.assignment.label} · {target.assignment.provenance}{#if target.assignment.source_note}<br />{target.assignment.source_note}{/if}</p>
          {/if}
          <div class="artwork-target-actions">
            <button type="button" class="btn btn-primary" disabled={!!target.current_image&&!replacement} onclick={assignTarget}>Assign selected artwork</button>
          </div>
        {/if}
      {/if}
      <div class="artwork-target-actions">
        <button type="button" class="btn btn-secondary" onclick={closeTarget}>{referenceMode ? "Close reference board" : "Close assignment"}</button>
      </div>
    </fieldset>
  {/if}
  <div class="artwork-workspace">
    <div class="artwork-gallery-panel">
      <h2>Saved artwork ({records.length})</h2>
      {#if !records.length}<p class="artwork-empty-note">No artwork is saved. Import an original image to begin.</p>{/if}
      <div class="asset-grid">
        {#each visible as asset (asset.id)}
          <article class="artwork-card">
            <div class="artwork-thumb-wrap">
              {#if thumbs[asset.id]}<img src={thumbs[asset.id]} alt={asset.label} />{:else}<p class="artwork-thumb-missing">Preview unavailable</p>{/if}
            </div>
            <h3>{asset.label}</h3><p class="artwork-card-meta">{asset.role} · {asset.provenance}</p>
            <div class="artwork-card-actions">
              <button type="button" class="btn btn-secondary" disabled={busy} onclick={()=>edit(asset)}>Edit details</button>
              <button type="button" class="btn btn-secondary" disabled={busy} onclick={()=>chooseTarget(asset)}>Use in book</button>
              {#if isReferenceRole(asset.role)}<button type="button" class="btn btn-secondary" disabled={busy} onclick={()=>chooseTarget(asset,true)}>Use as reference</button>{/if}
            </div>
          </article>
        {/each}
      </div>
      {#if records.length>12}
        <nav class="artwork-pagination" aria-label="Artwork pages"><button type="button" class="btn btn-secondary" disabled={busy||page===0} onclick={()=>changePage(-1)}>Previous</button> <span>{page+1} / {Math.ceil(records.length/12)}</span> <button type="button" class="btn btn-secondary" disabled={busy||(page+1)*12>=records.length} onclick={()=>changePage(1)}>Next</button></nav>
      {/if}
    </div>
    <aside class="artwork-import-panel">
      <fieldset class="artwork-import-fieldset" disabled={busy}>
        <legend>{selected ? "Edit artwork details" : "Import artwork"}</legend>
        {#if !selected}<label>Type <select bind:value={role}>{#each roles as r}<option value={r}>{r}</option>{/each}</select></label>{/if}
        <label>Name <input bind:value={label} maxlength="120" required /></label>
        <label>Source / notes <textarea bind:value={metadata} maxlength="2000" rows="3"></textarea></label>
        <div class="artwork-import-actions">
          {#if selected}
            <button type="button" class="btn btn-primary" disabled={!label.trim()} onclick={saveEdit}>Save details</button>
            <button type="button" class="btn btn-secondary" onclick={()=>{selected=null;label="";metadata="";}}>Cancel edit</button>
          {:else}
            <button type="button" class="btn btn-primary" disabled={!label.trim()} onclick={importImage}>Choose image and import</button>
          {/if}
        </div>
      </fieldset>
    </aside>
  </div>
</section>
<style>
.art-library{max-width:72rem;width:100%;margin:auto;padding:1rem;line-height:1.5;box-sizing:border-box;overflow-x:hidden}
.artwork-header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.75rem;margin-bottom:.5rem}
.artwork-header-main{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem;min-width:0}
.artwork-header-main h1{margin:0;font-size:1.5rem;line-height:1.2}
.artwork-subtitle{margin:.2rem 0 0;font-size:.9rem;color:var(--ink-soft,#5c4e40)}
.artwork-workspace{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(16rem,1fr);gap:1rem;align-items:start;min-width:0;max-width:100%}
.artwork-gallery-panel,.artwork-import-panel{min-width:0;max-width:100%}
fieldset{display:flex;flex-wrap:wrap;align-items:end;gap:.75rem;padding:1rem;margin-block:.75rem;border:2px solid var(--border,#d9c8ae);border-radius:.75rem;background:var(--card,#fffdf8);min-width:0;max-width:100%;box-sizing:border-box}
.artwork-import-fieldset{flex-direction:column;align-items:stretch}
.artwork-target-controls{width:100%;display:flex;flex-wrap:wrap;align-items:end;gap:.75rem;min-width:0}
.artwork-target-actions,.artwork-import-actions,.artwork-card-actions{display:flex;flex-wrap:wrap;gap:.45rem;min-width:0;max-width:100%}
label{display:grid;gap:.3rem;min-width:0;flex:1 1 12rem}
input,select,textarea{font:inherit;padding:.45em;width:100%;box-sizing:border-box;border:2px solid var(--border,#d9c8ae);border-radius:8px;background:#fff;color:var(--ink,#261d15)}
.asset-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr));gap:1rem;min-width:0}
article{padding:.75rem;border:2px solid var(--border,#d9c8ae);border-radius:.75rem;background:var(--card,#fffdf8);overflow-wrap:anywhere;min-width:0;display:flex;flex-direction:column;gap:.45rem}
img{width:100%;height:12rem;object-fit:contain;display:block}
h3{font-size:1rem;margin:.25rem 0 0}
.hint{font-size:.9rem;color:var(--ink-soft,#5c4e40)}.error{font-weight:bold;color:var(--danger,#b3372a)}.art-library [role="status"]{overflow-wrap:anywhere}.replace-confirm{display:flex;align-items:center;gap:.5rem;width:100%}.replace-confirm input{width:auto;flex:none}
.reference-board{width:100%;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr));gap:.7rem;min-width:0}
.reference-board h3{grid-column:1/-1;margin:.25rem 0}.reference-board img{height:8rem}.reference-board h4{text-transform:capitalize;margin:.25rem 0}
.art-library .btn{white-space:normal;text-align:center;max-width:100%}
.art-library .btn[disabled]{opacity:1;background:#ebe2d4;color:#4f4337;border-color:#b9a78e;cursor:not-allowed}
@media (max-width:54rem){.artwork-workspace{grid-template-columns:minmax(0,1fr)}}
</style>