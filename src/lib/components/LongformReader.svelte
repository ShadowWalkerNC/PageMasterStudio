<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import LongformArtwork from "./LongformArtwork.svelte";

  type Summary = { heading: string | null; linear: boolean; blocks: number; art: number };
  type FidelityReport = {
    chapter_count: number;
    heading_count: number;
    text_block_count: number;
    inline_art_count: number;
    stripped_external_links: number;
    has_title: boolean;
    has_creators: boolean;
    has_language: boolean;
    has_rights: boolean;
    preserved: string[];
    changed_or_stripped: string[];
  };
  type Preview = {
    session: string; sha256: string; bytes: number; title: string | null;
    creators: string[]; language: string | null; identifier: string | null;
    rights_statement: string | null; chapters: Summary[];
    fidelity?: FidelityReport;
  };
  type ArtMarker = { resource_id: number; after_text_blocks: number; alt: string | null; internal_name: string };
  type Chunk = {
    index: number; start: number; next: number | null; total_blocks: number;
    heading: string | null; text_blocks: string[]; art: ArtMarker[];
    stripped_external_links: number;
  };
  type Raster = { data_uri: string; width: number; height: number; source_width: number; source_height: number; source_sha256: string; edition_sha256: string };
  let artQueue: Promise<void> = Promise.resolve();
  function loadArt(session:string, sha:string, chapter:number, resourceId:number, active:()=>boolean):Promise<Raster> {
    const task = artQueue.then(async () => {
      if (!active() || !alive || preview?.session !== session || chunk?.index !== chapter) throw new Error("Preview closed.");
      const result = await invoke<Raster>("longform_art", { session, chapter, resourceId });
      if (!active() || !alive || preview?.session !== session || chunk?.index !== chapter) throw new Error("Preview closed.");
      if (result.edition_sha256 !== sha || !result.data_uri.startsWith("data:image/png;base64,") || result.data_uri.length > 8_400_000) throw new Error("Unexpected artwork response.");
      return result;
    });
    artQueue = task.then(() => undefined, () => undefined);
    return task;
  }
  const EDITION_COVER_COLORS = [
    "#8c3f1d",
    "#2a5c4f",
    "#334b76",
    "#7a3647",
    "#6b5825",
    "#4e3f6b",
  ];
  function editionCoverColor(sha: string): string {
    let hash = 0;
    for (let i = 0; i < Math.min(sha.length, 16); i += 1) {
      hash = (hash * 31 + sha.charCodeAt(i)) >>> 0;
    }
    return EDITION_COVER_COLORS[hash % EDITION_COVER_COLORS.length];
  }
  type SavedEdition = {sha256:string;bytes:number;title:string|null;creators:string[];language:string|null;identifier:string|null;rights_statement:string|null;age_suggestion:string|null};
  type Listing = {books:SavedEdition[];used_bytes:number;max_bytes:number;max_books:number;pending_count:number};
  let shelf = $state<Listing|null>(null);
  let shelfBusy = $state(false);
  let shelfError = $state("");
  let shelfNotice = $state("");
  let savedPage = $state(0);
  let viewportWidth = $state(1024);
  let viewportHeight = $state(700);
  let savedSize = $derived(viewportWidth < 540 || viewportHeight < 580 ? 2 : viewportHeight < 740 || viewportWidth < 760 ? 3 : 4);
  let savedPages = $derived(Math.max(1,Math.ceil((shelf?.books.length??0)/savedSize)));
  let currentSavedPage = $derived(Math.min(savedPage,savedPages-1));
  let shownSaved = $derived((shelf?.books??[]).slice(currentSavedPage*savedSize,(currentSavedPage+1)*savedSize));
  function moveSavedPage(delta:number){savedPage=Math.max(0,Math.min(savedPages-1,currentSavedPage+delta));}
  let saving = $state(false);
  let confirmingImport = $state(false);
  let importingEditable = $state(false);
  let importedBookId = $state<string | null>(null);
  let importedBookTitle = $state<string | null>(null);
  async function importAsEditableBook() {
    if (!preview || importingEditable || busy) return;
    const current = preview;
    importingEditable = true; shelfError = ""; shelfNotice = "";
    try {
      const created = await invoke<{ book: { id: string; title: string } }>("import_longform_as_book", {
        owner,
        session: current.session,
      });
      if (!alive || preview?.session !== current.session) return;
      confirmingImport = false;
      importedBookId = created.book.id;
      importedBookTitle = created.book.title;
      shelfNotice = `Imported editable book “${created.book.title}”.`;
    } catch (e) {
      if (alive) shelfError = String(e);
    } finally {
      if (alive) importingEditable = false;
    }
  }
  async function undoEditableImport() {
    if (!importedBookId || importingEditable) return;
    const id = importedBookId;
    const title = importedBookTitle ?? "imported book";
    importingEditable = true; shelfError = ""; shelfNotice = "";
    try {
      await invoke("delete_book", { id });
      if (!alive) return;
      importedBookId = null;
      importedBookTitle = null;
      shelfNotice = `Undid import of “${title}”.`;
    } catch (e) {
      if (alive) shelfError = String(e);
    } finally {
      if (alive) importingEditable = false;
    }
  }
  async function refreshShelf(){
    if(shelfBusy)return;
    shelfBusy=true;shelfError="";
    try {
      const result=await invoke<Listing>("list_longform_library");
      if(alive)shelf=result;
    }catch(e){if(alive)shelfError=String(e);}
    finally{if(alive)shelfBusy=false;}
  }
  async function addToShelf(){
    if(!preview||saving||shelfBusy||saved)return;
    const current=preview; saving=true;shelfError="";shelfNotice="";
    try{
      const result=await invoke<{sha256:string;duplicate:boolean}>("add_longform_library",{owner,session:current.session});
      if(!alive||preview?.session!==current.session)return;
      if(result.sha256!==current.sha256)throw new Error("Saved edition identity mismatch.");
      shelfNotice=result.duplicate?"Already in your local library.":"Saved exact original in your local library.";
      await refreshShelf();
      queueReadingLocation();
    }catch(e){if(alive)shelfError=String(e);}
    finally{if(alive)saving=false;}
  }
  onMount(()=>{void refreshShelf();});
  let { onBack, reduceMotion=false }: { onBack: () => void; reduceMotion?:boolean } = $props();
  let preview = $state<Preview | null>(null);
  let saved = $derived(!!preview && !!shelf?.books.some(book=>book.sha256===preview?.sha256));
  // Local WebView preference only: exact source digest + bounded chapter/chunk
  // and reflow-friendly viewport fraction. Never store titles, text or art.
  const RESUME_KEY="pagemaster.longform.resume.v1";
  type ResumeLocation={chapter:number;start:number;fraction:number};
  function readLocations():Record<string,ResumeLocation>{
    try{
      const raw=localStorage.getItem(RESUME_KEY);if(!raw||raw.length>32768)return {};
      const parsed:unknown=JSON.parse(raw);
      if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))return {};
      return Object.fromEntries(Object.entries(parsed).slice(-64).filter(([id,v])=>
        /^[0-9a-f]{64}$/.test(id)&&v&&typeof v==="object"&&Number.isSafeInteger(v.chapter)&&v.chapter>=0&&v.chapter<=100000&&
        Number.isSafeInteger(v.start)&&v.start>=0&&v.start<=1000000&&Number.isFinite(v.fraction)&&v.fraction>=0&&v.fraction<=1));
    }catch{return {};}
  }
  let resumeLocations=$state<Record<string,ResumeLocation>>(readLocations());
  let restoringLocation=false;
  let pendingResumeFraction:number|null=null;
  let resumeTimer:ReturnType<typeof setTimeout>|null=null;
  function saveReadingLocation(){
    if(!saved||!preview||!chunk||busy||restoringLocation||pendingResumeFraction!==null||selectedMarker!==null)return;
    const id=preview.sha256;if(!/^[0-9a-f]{64}$/.test(id))return;
    const fraction=readingViewport.max>0?Math.round(1000*readingViewport.top/readingViewport.max)/1000:0;
    const location={chapter:chunk.index,start:chunk.start,fraction};
    const old=resumeLocations[id];
    if(old&&old.chapter===location.chapter&&old.start===location.start&&old.fraction===location.fraction)return;
    if(!old&&location.chapter===0&&location.start===0&&fraction===0)return;
    const updated={...resumeLocations};delete updated[id];
    if(location.chapter!==0||location.start!==0||fraction!==0)updated[id]=location;
    resumeLocations=Object.fromEntries(Object.entries(updated).slice(-64));
    try{localStorage.setItem(RESUME_KEY,JSON.stringify(resumeLocations));}catch{/* unavailable local preference never blocks reading */}
  }
  function queueReadingLocation(){
    if(!saved||busy||restoringLocation||pendingResumeFraction!==null)return;
    if(resumeTimer!==null)clearTimeout(resumeTimer);
    resumeTimer=setTimeout(()=>{resumeTimer=null;saveReadingLocation();},200);
  }
  function validLocation(h:Preview):ResumeLocation|null{
    const loc=resumeLocations[h.sha256];if(!loc)return null;
    const entry=h.chapters[loc.chapter];
    if(!entry||(entry.blocks===0?loc.start!==0:loc.start>=entry.blocks))return null;
    return loc;
  }
  let chunk = $state<Chunk | null>(null);
  let busy = $state(false);
  let error = $state("");
  type DeskTheme = "paper" | "cream" | "dark";
  const DESK_THEMES: readonly { id: DeskTheme; label: string }[] = [
    { id: "paper", label: "Paper" },
    { id: "cream", label: "Cream" },
    { id: "dark", label: "Dark" },
  ];
  let deskTheme = $state<DeskTheme>("paper");
  let font = $state(21);
  let safeFont = $derived(Math.max(18, Math.min(32, font)));
  let activeIndex = $state(0);
  let priorStarts = $state<number[]>([]);
  let chapterBack = $state<Array<{index:number;start:number;prior:number[]}>>([]);
  let article = $state<HTMLElement | undefined>(undefined);
  let flow = $state<HTMLDivElement|null>(null);
  let readingViewport=$state({top:0,max:0,step:1});
  let turnToken=$state(0);
  let turnAhead=$state(true);
  const readingScreen=$derived(Math.min(Math.ceil(readingViewport.max/readingViewport.step)+1,Math.round(readingViewport.top/readingViewport.step)+1));
  const readingScreens=$derived(Math.ceil(readingViewport.max/readingViewport.step)+1);
  function measureReadingPage(){
    if(!flow)return;
    const height=flow.clientHeight;
    // Preserve a small line-overlap instead of skipping text between screens.
    const step=Math.max(1,height-Math.min(48,Math.floor(height/4)));
    const max=Math.max(0,flow.scrollHeight-height);
    if(pendingResumeFraction!==null&&height>0){flow.scrollTop=Math.round(max*pendingResumeFraction);pendingResumeFraction=null;}
    readingViewport={top:Math.max(0,Math.min(max,flow.scrollTop)),max,step};
    queueReadingLocation();
  }
  $effect(()=>{
    const el=flow;const _dependencies=[font,chunk,viewportWidth,viewportHeight];
    if(!el)return;
    let active=true;void tick().then(()=>{if(active)measureReadingPage();});
    let observer:ResizeObserver|undefined;
    if(typeof ResizeObserver!=="undefined"){
      observer=new ResizeObserver(()=>measureReadingPage());
      observer.observe(el);
      const content=el.querySelector(".lf-flow-content");
      if(content)observer.observe(content);
    }
    return()=>{active=false;observer?.disconnect();};
  });
  const owner = crypto.randomUUID();
  // A source can reuse one raster in multiple distinct placements. Track
  // placement ordinal, not resource ID, so alt/caption and focus stay exact.
  let selectedArt = $state<number | null>(null);
  let selectedMarker=$derived(selectedArt===null?null:chunk?.art[selectedArt]??null);
  function markersAt(after:number){
    return (chunk?.art??[]).map((marker,index)=>({marker,index})).filter(({marker})=>marker.after_text_blocks===after);
  }
  async function hideArt(){
    const index=selectedArt;selectedArt=null;await tick();
    if(index!==null)flow?.querySelector<HTMLButtonElement>(`button[data-art-index="${index}"]`)?.focus({preventScroll:true});
  }
  function handleKeydown(event: KeyboardEvent) {
    if(event.defaultPrevented)return;
    if(event.key==="Escape"){
      if(selectedMarker!==null){event.preventDefault();void hideArt();return;}
      if(!busy&&!saving){event.preventDefault();onBack();}
      return;
    }
    if(!preview||!chunk||busy||saving||selectedMarker!==null||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return;
    const target=event.target;
    if(target instanceof HTMLElement && target.closest("input,textarea,select,button,a,[contenteditable=true]"))return;
    if(event.key==="PageDown"||event.key==="ArrowRight"){event.preventDefault();void moveReadingPage(1);}
    else if(event.key==="PageUp"||event.key==="ArrowLeft"){event.preventDefault();void moveReadingPage(-1);}
  }
  let alive = true;
  let request = 0;

  async function choose(id?:string) {
    if (busy || saving || (id && shelfBusy)) return;
    const seq = ++request;
    saveReadingLocation();
    busy = true; error = ""; shelfNotice=""; preview = null; chunk = null; priorStarts = []; chapterBack=[]; selectedArt = null;pendingResumeFraction=null;
    try {
      const result = id ? await invoke<Preview | null>("open_longform_library", {owner,id}) : await invoke<Preview | null>("open_longform_preview", { owner });
      if (!alive || seq !== request) return;
      if (!result) return;
      if(id&&result.sha256!==id)throw new Error("Saved edition digest did not match the selected book.");
      preview = result;
      const loc=id?validLocation(result):null;
      restoringLocation=loc!==null;
      try{
        const resumed=await getChunk(loc?.chapter??0,loc?.start??0);
        if(alive&&loc&&preview?.session===result.session&&resumed?.index===loc.chapter&&resumed.start===loc.start){
          pendingResumeFraction=loc.fraction;
          await tick();measureReadingPage();
        }
      }finally{restoringLocation=false;queueReadingLocation();}
    } catch (e) {
      if (alive && seq === request) error = String(e);
    } finally {
      if (alive && seq === request) busy = false;
    }
  }

  async function getChunk(index: number, start: number):Promise<Chunk|null> {
    const current = preview;
    if (!current) return null;
    saveReadingLocation();
    const seq = ++request;
    busy = true; error = ""; selectedArt = null;if(!restoringLocation)pendingResumeFraction=null;
    try {
      const result = await invoke<Chunk>("longform_chapter", { session: current.session, index, start });
      if (!alive || seq !== request || preview?.session !== current.session) return null;
      if (result.index !== index || result.start !== start) throw new Error("Chapter response did not match the request.");
      chunk = result; activeIndex = index;
      await tick();
      if (flow) { flow.scrollLeft = 0; flow.scrollTop = 0; measureReadingPage(); }
      return result;
    } catch (e) {
      if (alive && seq === request) error = String(e);
      return null;
    } finally {
      if (alive && seq === request) {busy = false;queueReadingLocation();}
    }
  }

  async function goto(index: number, retainPageHistory=false) {
    if (!busy && preview && index >= 0 && index < preview.chapters.length) {
      await getChunk(index, 0);
      if(chunk?.index===index&&chunk.start===0){
        priorStarts = [];
        if(!retainPageHistory)chapterBack=[];
      }
    }
  }
  async function nextSection() {
    const c = chunk;
    if (!busy && c && c.next !== null) {
      const before = c.start;
      await getChunk(activeIndex, c.next);
      if (chunk?.index === c.index && chunk.start === c.next) priorStarts = [...priorStarts, before];
    }
  }
  async function previousSection() {
    if (busy || !priorStarts.length) return;
    const before = priorStarts.at(-1)!;
    await getChunk(activeIndex, before);
    if (chunk?.start === before) {
      priorStarts = priorStarts.slice(0, -1);
      // Back from the beginning of a chunk returns to the last visible screen
      // of its previous chunk rather than dropping the reader at its opening.
      await tick();
      if(flow){flow.scrollTop=Math.max(0,flow.scrollHeight-flow.clientHeight);measureReadingPage();}
    }
  }
  async function moveReadingPage(direction:1|-1){
    if(busy||saving||!flow||!preview||!chunk||selectedMarker!==null)return;
    measureReadingPage();
    const {top,max,step}=readingViewport;
    const target=direction>0?Math.min(max,top+step):Math.max(0,top-step);
    const beforeIndex=chunk.index,beforeStart=chunk.start;
    if(Math.abs(target-top)>1){
      flow.scrollTop=target;measureReadingPage();
    }else if(direction>0){
      if(chunk.next!==null){
        await nextSection();
        if(chunk?.index===beforeIndex&&chunk.start===beforeStart)return;
      }else if(activeIndex+1<preview.chapters.length){
        const before={index:activeIndex,start:chunk.start,prior:[...priorStarts]};
        await goto(activeIndex+1,true);
        if(chunk?.index!==before.index+1||chunk.start!==0)return;
        chapterBack=[...chapterBack,before];
      }else return;
    }else if(priorStarts.length){
      await previousSection();
      if(chunk?.index===beforeIndex&&chunk.start===beforeStart)return;
    }else if(chapterBack.length){
      const prev=chapterBack.at(-1)!;
      await getChunk(prev.index,prev.start);
      if(chunk?.index!==prev.index||chunk.start!==prev.start)return;
      chapterBack=chapterBack.slice(0,-1);priorStarts=prev.prior;
      await tick();
      if(flow){flow.scrollTop=Math.max(0,flow.scrollHeight-flow.clientHeight);measureReadingPage();}
    }else return;
    if(!reduceMotion){turnAhead=direction>0;turnToken+=1;}
  }

  onDestroy(() => {
    if(resumeTimer!==null)clearTimeout(resumeTimer);
    saveReadingLocation();
    alive = false; request++;
    void invoke("close_longform_preview", { owner }).catch(() => { /* app may be closing */ });
  });
</script>

<svelte:window bind:innerWidth={viewportWidth} bind:innerHeight={viewportHeight} onkeydown={handleKeydown} />
<section class="longform" class:is-landing={!preview} aria-label="Local EPUB reader">
  <header class="lf-toolbar">
    <button type="button" class="btn" onclick={onBack}>Back to library</button>
    <button type="button" class="btn" disabled={busy || saving} onclick={()=>choose()}>{preview ? "Open another EPUB" : "Choose local EPUB"}</button>
    <div class="lf-theme-group" role="group" aria-label="Reading desk theme">
      {#each DESK_THEMES as theme (theme.id)}
        <button
          type="button"
          class="btn lf-theme-btn"
          class:is-active={deskTheme === theme.id}
          aria-pressed={deskTheme === theme.id}
          onclick={() => (deskTheme = theme.id)}
        >{theme.label}</button>
      {/each}
    </div>
    <label class="font-label">Text size
      <input type="range" min="18" max="32" step="1" bind:value={font} aria-label="Reading text size" />
      <span>{safeFont}px</span>
    </label>
  </header>
  <details class="privacy"><summary>Private local reading</summary><p>Original file stays unchanged. View original illustrations as safe local rasters. No upload, automatic import, or active web links; when saved to your local library, your reading place stays strictly on this device. Save an exact local copy only with Add to local library.</p></details>
  {#if busy}<p role="status" aria-live="polite">Opening or loading local chapter…</p>{/if}
  {#if error}<p class="lf-error" role="alert">{error}</p>{/if}
  {#if shelfError}<p class="lf-error" role="alert">{shelfError}</p>{/if}
  {#if shelfNotice}<p role="status">{shelfNotice}</p>{/if}
  {#if preview}
    <div class="lf-toolbar">
      <button type="button" class="btn" disabled={saved||saving||busy||shelfBusy} onclick={addToShelf}>{saving?"Saving original":saved?"Saved in local library":"Add to local library"}</button>
      {#if !confirmingImport && !importedBookId}
        <button type="button" class="btn btn-secondary" disabled={busy || importingEditable} onclick={() => (confirmingImport = true)}>
          Import as Editable Book
        </button>
      {:else if confirmingImport}
        <button type="button" class="btn btn-primary" disabled={importingEditable} onclick={importAsEditableBook}>
          {importingEditable ? "Importing…" : "Confirm import"}
        </button>
        <button type="button" class="btn btn-secondary" disabled={importingEditable} onclick={() => (confirmingImport = false)}>
          Cancel
        </button>
      {/if}
      {#if importedBookId}
        <button type="button" class="btn btn-danger" disabled={importingEditable} onclick={undoEditableImport}>
          Undo import
        </button>
      {/if}
      <span>Local exact copy only; publisher rights metadata is not redistribution clearance.</span>
    </div>
    {#if preview.fidelity}
      <section class="lf-fidelity-card" aria-label="EPUB Format Fidelity Report">
        <h3>Format Fidelity Report</h3>
        <div class="lf-fidelity-metrics">
          <span>{preview.fidelity.chapter_count} chapters</span>
          <span>{preview.fidelity.heading_count} headings</span>
          <span>{preview.fidelity.text_block_count} text blocks</span>
          <span>{preview.fidelity.inline_art_count} inline images</span>
          <span>{preview.fidelity.stripped_external_links} stripped links</span>
        </div>
        <div class="lf-fidelity-lists">
          <div>
            <strong>Preserved</strong>
            <ul>
              {#each preview.fidelity.preserved as item (item)}
                <li>{item}</li>
              {/each}
            </ul>
          </div>
          <div>
            <strong>Changed or stripped</strong>
            <ul>
              {#each preview.fidelity.changed_or_stripped as item (item)}
                <li>{item}</li>
              {/each}
            </ul>
          </div>
        </div>
      </section>
    {/if}
    <div class="lf-layout">
      <aside class="chapter-list" aria-label="Chapters in original spine order">
        <h2>{preview.title ?? "Untitled edition"}</h2>
        {#if preview.creators.length}<p>{preview.creators.join(", ")}</p>{/if}
        <p>{preview.chapters.length} original spine entries</p>
        <label for="lf-select">Choose chapter</label>
        {#if saved}<p class="source-note" title="Chapter and text-block position stay on this device; the viewport location adapts to your reading size.">Reading place saved on this device.</p>{/if}
        <select id="lf-select" value={activeIndex} disabled={busy} onchange={(e) => goto(Number(e.currentTarget.value))}>
          {#each preview.chapters as chapter, i}
            <option value={i}>{i + 1}. {chapter.heading ?? "Spine entry " + (i + 1)}{chapter.linear ? "" : " (supplement)"}</option>
          {/each}
        </select>
        <div class="lf-nav">
          <button type="button" class="btn" disabled={busy || activeIndex === 0} onclick={() => goto(activeIndex - 1)}>Previous</button>
          <button type="button" class="btn" disabled={busy || activeIndex + 1 >= preview.chapters.length} onclick={() => goto(activeIndex + 1)}>Next chapter</button>
          {#if saved&&(activeIndex>0||(chunk?.start??0)>0||readingViewport.top>1)}
            <button type="button" class="btn" disabled={busy} onclick={()=>goto(0)}>Start at beginning</button>
          {/if}
        </div>
        <details>
          <summary>Original edition and sources</summary>
          <dl>
            <dt>Language</dt><dd>{preview.language ?? "Not supplied"}</dd>
            <dt>Identifier</dt><dd>{preview.identifier ?? "Not supplied"}</dd>
            <dt>Original bytes</dt><dd>{preview.bytes.toLocaleString()}</dd>
            <dt>SHA-256</dt><dd class="digest">{preview.sha256}</dd>
            <dt>Publisher rights text (not clearance)</dt><dd>{preview.rights_statement ?? "Not supplied"}</dd>
          </dl>
          <p>No age recommendation inferred. Original source attribution is unchanged.</p>
        </details>
      </aside>

      <article class="chapter-paper" data-desk-theme={deskTheme} bind:this={article} tabindex="-1" style:--lf-font={safeFont + "px"}>
        <div class="lf-reading-area">
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (The bounded scrolling reading region is intentionally keyboard focusable.) -->
        <div class="lf-screen-flow" bind:this={flow} onscroll={measureReadingPage} tabindex="0" role="region" aria-label="Reading text viewport" inert={selectedMarker!==null} aria-hidden={selectedMarker!==null?"true":undefined} class:art-open={selectedMarker!==null}><div class="lf-flow-content" class:turn-a={turnToken>0&&turnToken%2===1&&!reduceMotion} class:turn-b={turnToken>0&&turnToken%2===0&&!reduceMotion} style:--turn-offset={turnAhead?"6px":"-6px"}>
        <p class="chapter-kicker">Chapter entry {activeIndex + 1} of {preview.chapters.length}</p>
        {#if chunk}
          <h1>{chunk.heading ?? "Spine entry " + (activeIndex + 1)}</h1>
          {#if chunk.stripped_external_links > 0}
            <p class="source-note">{chunk.stripped_external_links} external link label(s) are plain text; no link is active.</p>
          {/if}
          {#if chunk.start === 0}
            {#each markersAt(0) as {marker,index:ordinal}}
              {#key preview.session + ":" + chunk.index + ":" + chunk.start + ":" + ordinal}
                <div class="lf-art-marker"><button type="button" class="btn" data-resource-id={marker.resource_id} data-art-index={ordinal} aria-expanded={selectedArt===ordinal} onclick={()=>selectedArt=ordinal}>View original artwork{marker.alt ? " - " + marker.alt : ""}</button></div>
              {/key}
            {/each}
          {/if}
          {#each chunk.text_blocks as block, i}
            {#if !(chunk.start === 0 && i === 0 && block === chunk.heading)}<p class="chapter-text">{block}</p>{/if}
            {#each markersAt(chunk!.start+i+1) as {marker,index:ordinal}}
              {#key preview.session + ":" + chunk.index + ":" + chunk.start + ":" + ordinal}
                <div class="lf-art-marker"><button type="button" class="btn" data-resource-id={marker.resource_id} data-art-index={ordinal} aria-expanded={selectedArt===ordinal} onclick={()=>selectedArt=ordinal}>View original artwork{marker.alt ? " - " + marker.alt : ""}</button></div>
              {/key}
            {/each}
          {/each}
          {#if chunk.total_blocks === 0 && chunk.art.length === 0}<p>No plain text in this entry.</p>{/if}
        {/if}
        </div></div>
        {#if chunk && selectedMarker}
          <div class="lf-art-preview" role="region" aria-label="Original artwork preview">
            {#key preview.session+":"+chunk.index+":"+chunk.start+":"+selectedArt}
              <LongformArtwork marker={selectedMarker} session={preview.session} sha={preview.sha256} chapter={chunk.index} load={loadArt} selected={true} onSelect={hideArt} />
            {/key}
          </div>
        {/if}
        </div>
        {#if chunk}
          <footer class="lf-nav">
            <button type="button" class="btn" disabled={busy || selectedMarker!==null || (readingViewport.top<=1 && priorStarts.length===0&&chapterBack.length===0)} onclick={()=>moveReadingPage(-1)}>Previous page</button>
            <span aria-live="polite">Screen {readingScreen} / {readingScreens} · {chunk.total_blocks === 0 ? "Artwork entry" : "Text blocks " + (chunk.start + 1) + "–" + (chunk.start + chunk.text_blocks.length) + " of " + chunk.total_blocks}</span>
            <button type="button" class="btn" disabled={busy || selectedMarker!==null || (readingViewport.max-readingViewport.top<=1 && chunk.next===null && activeIndex+1>=preview.chapters.length)} onclick={()=>moveReadingPage(1)}>Next page</button>
          </footer>
        {/if}
      </article>
    </div>
  {:else if !busy}
    <section class="local-shelf" aria-label="Saved long-form editions">
      <h2>Read an EPUB / My local library</h2>
      <p class="shelf-intro">Saved books are stored source metadata, not a fresh verification. Open an edition to verify its original bytes, or choose a local EPUB.</p>
      {#if shelfBusy}<p role="status">Loading saved edition metadata.</p>
      {:else if shelf}
        <nav class="lf-nav saved-pagination" aria-label="Saved editions pages">
          <button type="button" class="btn btn-secondary" aria-label="Previous saved editions page" onclick={()=>moveSavedPage(-1)} disabled={currentSavedPage===0}>Previous</button>
          <span role="status" aria-live="polite">{currentSavedPage+1} / {savedPages} / {shelf.books.length} saved / {shelf.max_books} max / {(shelf.used_bytes/1048576).toFixed(1)} of {(shelf.max_bytes/1048576).toFixed(0)} MiB</span>
          <button type="button" class="btn btn-secondary" aria-label="Next saved editions page" onclick={()=>moveSavedPage(1)} disabled={currentSavedPage+1===savedPages}>Next</button>
        </nav>
        {#if shelf.books.length===0}<p>No saved editions yet. Choose an EPUB and explicitly add it after previewing.</p>{/if}
        <div class="saved-editions-grid">
          {#each shownSaved as book (book.sha256)}
            <article class="saved-edition saved-edition-card">
              <div
                class="saved-edition-cover"
                style={`--edition-cover: ${editionCoverColor(book.sha256)}`}
                aria-hidden="true"
              >
                <span class="saved-edition-cover-band"></span>
                <span class="saved-edition-cover-title">{book.title ?? "Untitled edition"}</span>
                <span class="saved-edition-cover-lang">{book.language ? book.language.toUpperCase() : "EPUB"}</span>
              </div>
              <div class="saved-edition-body">
                <h3>{book.title ?? "Untitled edition"}</h3>
                <p class="saved-edition-creators">{book.creators.join(", ") || "Creator not supplied"}</p>
                <div class="saved-edition-meta">
                  <span class="saved-edition-pill">{(book.bytes / 1048576).toFixed(2)} MiB</span>
                  <span class="saved-edition-pill">{book.language ?? "Language not supplied"}</span>
                </div>
                <details class="saved-edition-details">
                  <summary>Stored edition metadata (verify on open)</summary>
                  <p class="digest">{book.sha256}</p>
                  <p>{book.identifier ?? "Identifier not supplied"}</p>
                  <p>Publisher rights statement: {book.rights_statement ?? "Not supplied"} (not clearance)</p>
                  <p>Age recommendation not provided.</p>
                </details>
              </div>
              <div class="saved-edition-actions">
                <button type="button" class="btn btn-primary" disabled={busy || saving} onclick={() => choose(book.sha256)}>{resumeLocations[book.sha256]?"Resume saved edition":"Open saved edition"}</button>
              </div>
            </article>
          {/each}
        </div>
      {:else}<button type="button" class="btn" onclick={refreshShelf}>Retry library</button>{/if}
    </section>
  {/if}
</section>

<style>
  .longform {max-width:1200px;max-width:min(1200px,100%);margin:auto;padding:clamp(12px,2vw,24px);box-sizing:border-box;overflow-x:hidden}
  .lf-fidelity-card {margin:.4rem 0;padding:.65rem .85rem;border:1px solid var(--border,#d9c8ae);border-radius:10px;background:var(--card,#fffdf8);font-size:.86rem}
  .lf-fidelity-card h3 {margin:0 0 .35rem;font-size:.98rem}
  .lf-fidelity-metrics {display:flex;flex-wrap:wrap;gap:.35rem .75rem;font-weight:700;margin-bottom:.4rem}
  .lf-fidelity-lists {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr));gap:.5rem}
  .lf-fidelity-lists ul {margin:.2rem 0 0;padding-left:1.1rem}
  .longform.is-landing {margin:0 auto;width:100%;padding:.25rem 0;display:flex;flex-direction:column;gap:.35rem}
  .is-landing .local-shelf {padding:.5rem .75rem}
  .is-landing .local-shelf h2 {margin:.1rem 0;font-size:1.15rem}
  .is-landing .shelf-intro {margin:.2rem 0;font-size:.82rem}
  .is-landing .saved-pagination {justify-content:space-between;gap:.4rem;flex-wrap:wrap}
  .is-landing .saved-editions-grid {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr));gap:.85rem;margin-top:.65rem}
  .is-landing .saved-edition-card {display:flex;flex-direction:column;justify-content:space-between;gap:.65rem;padding:.85rem;border:2px solid var(--border,#d9c8ae);border-radius:12px;background:var(--card,#fffdf8);min-width:0;overflow-wrap:anywhere}
  .is-landing .saved-edition-cover {background:var(--edition-cover,#334b76);color:#fffdf8;border-radius:8px;padding:.7rem .75rem;display:flex;flex-direction:column;justify-content:space-between;min-height:5.25rem;box-shadow:inset 8px 0 0 rgba(0,0,0,.18)}
  .is-landing .saved-edition-cover-band {height:3px;width:2.5rem;border-radius:999px;background:rgba(255,253,248,.5)}
  .is-landing .saved-edition-cover-title {font-family:Georgia,serif;font-weight:700;font-size:.95rem;line-height:1.2;display:-webkit-box;-webkit-line-clamp:2;line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
  .is-landing .saved-edition-cover-lang {font-size:.7rem;font-weight:700;letter-spacing:.05em;opacity:.88;align-self:flex-end}
  .is-landing .saved-edition-body {display:flex;flex-direction:column;gap:.35rem;min-width:0;flex:1}
  .is-landing .saved-edition-body h3 {font-size:1rem;line-height:1.25;margin:0}
  .is-landing .saved-edition-creators {margin:0;font-size:.86rem;color:var(--ink-soft,#5c4e40)}
  .is-landing .saved-edition-meta {display:flex;flex-wrap:wrap;gap:.35rem}
  .is-landing .saved-edition-pill {font-size:.76rem;font-weight:700;padding:.15rem .5rem;border-radius:999px;background:var(--accent-soft,#f5e2d0);color:var(--ink,#261d15)}
  .is-landing .saved-edition-details {font-size:.82rem}
  .is-landing .saved-edition-details[open] {max-height:9rem;overflow:auto}
  .is-landing .saved-edition-actions {display:flex;flex-wrap:wrap}
  .is-landing .saved-edition-actions .btn {width:100%}
  .privacy {margin:.15rem 0}.privacy p{margin:.3rem 0}
  .lf-toolbar,.lf-nav {display:flex;gap:.65rem;align-items:center;flex-wrap:wrap;min-width:0;max-width:100%}
  .lf-toolbar .btn {min-height:48px}
  .lf-theme-group {display:inline-flex;align-items:center;gap:.3rem;flex-wrap:wrap}
  .lf-theme-btn {min-height:48px;min-width:48px;padding:.35rem .75rem;border:2px solid var(--border,#b0abaa);border-radius:8px;background:var(--card,#fffdf8);color:var(--ink,#261d15);font-weight:600}
  .lf-theme-btn.is-active {background:#334b76;border-color:#334b76;color:#fffdf8}
  .longform button:focus-visible,
  .longform select:focus-visible,
  .longform input:focus-visible,
  .longform summary:focus-visible {outline:3px solid #2b5cb8;outline-offset:2px}
  .font-label {display:flex;align-items:center;gap:.5rem;margin-inline-start:auto;max-width:100%;flex-wrap:wrap;min-height:48px}
  .font-label input[type="range"] {min-height:48px}
  .privacy,.source-note {font-size:.95rem;color:var(--text-muted,#525b69)}
  .lf-layout {display:grid;grid-template-columns:minmax(220px,280px) minmax(0,1fr);gap:clamp(12px,2vw,28px);align-items:start;min-width:0;max-width:100%}
  .chapter-list {padding:16px;border:1px solid var(--border,#b0abaa);border-radius:12px;background:var(--surface,#faf8f2);color:#28283a;min-width:0;max-width:100%}
  .chapter-list h2 {font-size:1.25rem;line-height:1.25;margin:.2rem 0}
  .chapter-list select {display:block;width:100%;max-width:100%;min-height:48px;margin:8px 0 16px;color:inherit;background:#fff;border:1px solid #9da7ad;border-radius:6px;padding:6px}
  .chapter-list details {margin-top:20px;overflow-wrap:anywhere}
  .chapter-list dt {font-weight:600;margin-top:10px}
  .chapter-list dd {margin:2px 0}
  .digest {font-family:monospace;font-size:.75rem}
  .chapter-paper {background:#fffdf7;color:#231f1a;border:1px solid #d4c4a4;border-radius:14px;padding:clamp(18px,4vw,48px);min-width:0;max-width:100%;box-sizing:border-box;overflow-x:hidden;box-shadow:inset 14px 0 24px -18px rgba(38,29,21,.16),0 10px 28px rgba(38,29,21,.12);overflow-wrap:anywhere}
  .chapter-paper[data-desk-theme="paper"] {background:#ffffff;color:#1d1b18;border-color:#c9c5bd}
  .chapter-paper[data-desk-theme="cream"] {background:linear-gradient(180deg,#fffdf5 0%,#f5ebd6 100%);color:#292218;border-color:#d4c4a4}
  .chapter-paper[data-desk-theme="dark"] {background:#191c22;color:#f3efe6;border-color:#454c5a;box-shadow:0 10px 28px rgba(0,0,0,.35)}
  .chapter-paper[data-desk-theme="dark"] .chapter-kicker {color:#e7c278}
  .chapter-paper[data-desk-theme="dark"] .source-note {color:#cbd3df}
  .chapter-paper[data-desk-theme="dark"] .lf-nav {border-top-color:#454c5a}
  .chapter-paper[data-desk-theme="dark"] .btn {background:#262b35;color:#f3efe6;border-color:#687285}
  .chapter-paper[data-desk-theme="dark"] .lf-screen-flow:focus-visible,
  .chapter-paper[data-desk-theme="dark"] button:focus-visible {outline-color:#f0c975}
  .chapter-kicker {font:600 .9rem system-ui;color:#79551c}
  .chapter-paper h1 {font-family:Georgia,serif;line-height:1.15;font-size:clamp(25px,4vw,38px);margin:.5rem 0 1rem;overflow-wrap:anywhere}
  .chapter-text {font-family:Georgia,serif;font-size:max(18px,var(--lf-font,21px));line-height:1.72;max-width:66ch;margin:0 auto 1em;white-space:pre-line;overflow-wrap:anywhere}
  .lf-error {font-weight:600;color:#b93838}
  .local-shelf {padding:16px;border:1px solid var(--border,#b0abaa);border-radius:12px;min-width:0;max-width:100%}
  .saved-edition {display:flex;justify-content:space-between;align-items:start;gap:16px;padding:16px 0;border-top:1px solid var(--border,#b0abaa);overflow-wrap:anywhere;flex-wrap:wrap}
  .saved-edition h3 {margin:0 0 6px}
  .chapter-paper footer {font-size:.9rem;border-top:1px solid #d8cbb2;padding-top:16px;margin-top:24px;justify-content:space-between}
  @media(max-width:750px){.lf-layout{grid-template-columns:minmax(0,1fr)}.font-label{margin-inline-start:0}.chapter-list{padding:12px}.chapter-paper{padding:16px}}
  .longform:not(.is-landing){height:100%;min-height:0;display:flex;flex-direction:column;gap:.35rem;padding:.3rem}
  .longform:not(.is-landing) .lf-toolbar{gap:.35rem;font-size:.95rem}
  .longform:not(.is-landing) .lf-toolbar .btn{min-height:48px;padding:.35rem .75rem}
  .lf-layout{flex:1;min-height:0;align-items:stretch;grid-template-columns:minmax(170px,230px) minmax(0,1fr);gap:.5rem}
  .chapter-list{min-height:0;overflow:auto;padding:.65rem}.chapter-list h2{font-size:1rem}.chapter-list p{margin:.35rem 0;font-size:.9rem}.chapter-list select{margin:.3rem 0;min-height:48px}.chapter-list details{margin-top:.35rem;font-size:.9rem}.chapter-list .btn{min-height:48px;padding:.35rem .65rem}.chapter-list .lf-nav{gap:.35rem}
  .chapter-paper{display:flex;flex-direction:column;min-height:0;padding:.65rem;gap:.4rem}
  .lf-reading-area{position:relative;flex:1;min-height:0;min-width:0;max-width:100%;display:flex;flex-direction:column}
  .lf-screen-flow{flex:1;min-height:0;min-width:0;max-width:100%;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain}
  .lf-screen-flow.art-open{visibility:hidden}
  .lf-art-preview{position:absolute;inset:0;min-height:0;min-width:0;max-width:100%;display:flex;overflow:hidden}
  .lf-art-marker{break-inside:avoid;margin:.3rem auto;text-align:center;max-width:100%}
  .lf-art-marker .btn{min-height:48px;padding:.35rem .75rem;white-space:normal;max-width:100%;overflow-wrap:anywhere}
  .lf-flow-content{min-width:0;max-width:min(68ch,100%);margin-inline:auto;padding-inline:clamp(.25rem,1.5vw,1rem);overflow-x:hidden;overflow-wrap:anywhere}
  .lf-flow-content .chapter-text{max-width:min(68ch,100%);margin-inline:auto;line-height:1.65;margin-bottom:.9em}
  .lf-flow-content.turn-a{animation:lf-page-a .18s ease-out}
  .lf-flow-content.turn-b{animation:lf-page-b .18s ease-out}
  @keyframes lf-page-a{from{opacity:.75;transform:translateX(var(--turn-offset,6px))}to{opacity:1;transform:none}}
  @keyframes lf-page-b{from{opacity:.75;transform:translateX(var(--turn-offset,6px))}to{opacity:1;transform:none}}
  @media(prefers-reduced-motion:reduce){.lf-flow-content.turn-a,.lf-flow-content.turn-b{animation:none}.longform button{transition:none}}
  .lf-screen-flow:focus-visible{outline:3px solid #79551c;outline-offset:-3px}

  .chapter-paper .lf-nav{justify-content:space-between;gap:.35rem;font-size:.9rem;margin:0;padding:.35rem 0;border-top:1px solid #d8cbb2}
  .chapter-paper .lf-nav .btn{min-height:48px;padding:.35rem .65rem}
  @media(max-width:40rem){.lf-layout{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}.font-label{margin-inline-start:0}.chapter-list{max-height:12rem}.chapter-list p{margin:.15rem 0}.chapter-list details{margin:.2rem 0}.lf-toolbar .btn,.lf-theme-btn,.chapter-paper .lf-nav .btn{min-height:48px}}
  @media(max-width:750px){.lf-layout{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}.chapter-list{max-height:10rem}.chapter-list p{margin:.15rem 0}.chapter-list details{margin:.2rem 0}}
</style>

