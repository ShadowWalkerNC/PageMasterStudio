import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
vi.mock("svelte", () => vi.importActual<typeof import("svelte")>("../../../node_modules/svelte/src/index-client.js"));
vi.mock("svelte/internal/init-operations", () => vi.importActual("../../../node_modules/svelte/src/internal/init-operations.js"));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import { invoke } from "@tauri-apps/api/core";
import LongformReader from "./LongformReader.svelte";

const ipc = vi.mocked(invoke);
const sha = "a".repeat(64);
const header = {session:"1:"+sha,sha256:sha,bytes:112,title:"Fictional preview",creators:["Test writer"],language:"en",identifier:null,rights_statement:null,
  chapters:[{heading:"First",linear:true,blocks:2,art:1},{heading:"Second",linear:true,blocks:1,art:0}]};
const png = "data:image/png;base64,iVBORw0KGgo=";
const emptyShelf={books:[],used_bytes:0,max_bytes:536870912,max_books:32,pending_count:0};
let host:HTMLElement; let app:ReturnType<typeof mount> | undefined;
function click(label:string) {
  const button = Array.from(host.querySelectorAll("button")).find(b=>b.textContent?.trim()===label);
  if (!button) throw new Error("Missing button: "+label);
  button.click(); flushSync();
}
beforeEach(() => {
  localStorage.removeItem("pagemaster.longform.resume.v1");
  Object.defineProperty(HTMLElement.prototype,"scrollIntoView",{configurable:true,value:vi.fn()});
  vi.stubGlobal("IntersectionObserver",undefined);
  host=document.createElement("div");document.body.append(host);
});
afterEach(async () => {
  if(app) await unmount(app); app=undefined;
  host.remove();vi.unstubAllGlobals();vi.clearAllMocks();
});
describe("ephemeral longform reader",()=>{
  it("reads typed chunks, renders real local raster response, navigates and closes",async()=>{
    ipc.mockImplementation(async (command, args) => {
      if(command==="list_longform_library") return emptyShelf as never;
      if(command==="open_longform_preview") return header as never;
      if(command==="longform_chapter"){
        const {index,start}=args as {index:number;start:number};
        return (index===0?{
          index,start,next:start===0?1:null,total_blocks:2,heading:"First",
          text_blocks:[start===0?"<script>literal text</script>":"Continued"],art:start===0?[{resource_id:0,after_text_blocks:1,alt:"Exact art",internal_name:"original.png"}]:[],stripped_external_links:1
        }:{index,start,next:null,total_blocks:1,heading:"Second",text_blocks:["Second chapter"],art:[],stripped_external_links:0}) as never;
      }
      if(command==="longform_art") return {data_uri:png,width:2,height:3,source_width:2,source_height:3,source_sha256:"b".repeat(64),edition_sha256:sha} as never;
      if(command==="close_longform_preview") return undefined as never;
      throw new Error("Unexpected command");
    });
    app=mount(LongformReader,{target:host,props:{onBack:vi.fn()}});
    click("Choose local EPUB");
    await vi.waitFor(()=>expect(host.textContent).toContain("literal text"));
    expect(host.querySelector("img")).toBeNull();
    click("View original artwork - Exact art");
    await vi.waitFor(()=>expect(host.querySelector("img")?.getAttribute("src")).toBe(png));
    const art=host.querySelector("img")!;
    expect(art.closest(".lf-art-preview")).not.toBeNull();
    expect(host.querySelector(".lf-screen-flow")?.contains(art)).toBe(false);
    const flow=host.querySelector<HTMLElement>(".lf-screen-flow")!;
    // Svelte sets the boolean DOM property in jsdom; in a browser it also reflects the attribute.
    expect(flow.inert || flow.hasAttribute("inert")).toBe(true);
    expect(flow.getAttribute("aria-hidden")).toBe("true");
    expect(host.querySelector(".screen-nav")).toBeNull();
    expect(host.querySelector("script")).toBeNull();
    expect(ipc).toHaveBeenCalledWith("longform_art",{session:header.session,chapter:0,resourceId:0});
    expect(host.textContent).toContain("no link is active");
    click("Hide original artwork - Exact art");
    await vi.waitFor(()=>expect(host.querySelector("img")).toBeNull());
    expect(!!flow.inert || flow.hasAttribute("inert")).toBe(false);
    expect(flow.getAttribute("aria-hidden")).toBeNull();
    click("Next page");
    await vi.waitFor(()=>expect(host.textContent).toContain("Continued"));
    click("Previous page");
    await vi.waitFor(()=>expect(host.textContent).toContain("literal text"));
    const select=host.querySelector("select")!;
    select.value="1";select.dispatchEvent(new Event("change",{bubbles:true}));flushSync();
    await vi.waitFor(()=>expect(host.textContent).toContain("Second chapter"));
    expect(ipc).toHaveBeenCalledWith("longform_chapter",{session:header.session,index:1,start:0}); if(app){await unmount(app);app=undefined;} expect(ipc).toHaveBeenCalledWith("close_longform_preview", {owner:expect.any(String)});
  });
  it("turns measured adult reader screens before fetching more text, and returns to prior section end",async()=>{
    ipc.mockImplementation(async(command,args)=>{
      if(command==="list_longform_library")return emptyShelf as never;
      if(command==="open_longform_preview")return header as never;
      if(command==="longform_chapter"){
        const {index,start}=args as {index:number;start:number};
        return index===1?{index,start,next:null,total_blocks:1,heading:"Second",text_blocks:["New chapter opening"],art:[],stripped_external_links:0} as never:{index,start,next:start===0?1:null,total_blocks:2,heading:"First",text_blocks:[start===0?"First long text block":"Second text block"],art:[],stripped_external_links:0} as never;
      }
      return undefined as never;
    });
    app=mount(LongformReader,{target:host,props:{onBack:vi.fn(),reduceMotion:true}});
    click("Choose local EPUB");await vi.waitFor(()=>expect(host.textContent).toContain("First long text block"));
    const flow=host.querySelector<HTMLDivElement>(".lf-screen-flow")!;
    Object.defineProperties(flow,{clientHeight:{configurable:true,value:250},scrollHeight:{configurable:true,value:800}});
    flow.dispatchEvent(new Event("scroll"));flushSync();
    click("Next page");expect(flow.scrollTop).toBe(202);
    expect(ipc.mock.calls.filter(c=>c[0]==="longform_chapter")).toHaveLength(1);
    expect(flow.querySelector(".turn-a,.turn-b")).toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown",{key:"PageDown",cancelable:true}));flushSync();
    expect(flow.scrollTop).toBe(404);
    const select=host.querySelector("select")!;
    select.dispatchEvent(new KeyboardEvent("keydown",{key:"PageDown",bubbles:true,cancelable:true}));flushSync();
    expect(flow.scrollTop).toBe(404);
    click("Next page");expect(flow.scrollTop).toBe(550);
    expect(ipc.mock.calls.filter(c=>c[0]==="longform_chapter")).toHaveLength(1);
    click("Next page");await vi.waitFor(()=>expect(host.textContent).toContain("Second text block"));
    expect(flow.scrollTop).toBe(0);
    click("Previous page");await vi.waitFor(()=>expect(host.textContent).toContain("First long text block"));
    await vi.waitFor(()=>expect(flow.scrollTop).toBe(550));
    click("Next page");await vi.waitFor(()=>expect(host.textContent).toContain("Second text block"));
    flow.scrollTop=550;flow.dispatchEvent(new Event("scroll"));flushSync();
    click("Next page");await vi.waitFor(()=>expect(host.textContent).toContain("New chapter opening"));
    expect(flow.scrollTop).toBe(0);
    click("Previous page");await vi.waitFor(()=>expect(host.textContent).toContain("Second text block"));
    await vi.waitFor(()=>expect(flow.scrollTop).toBe(550));
  });
  it("preserves a reused raster's distinct placement alt and returns focus to the clicked placement",async()=>{
    ipc.mockImplementation(async(command)=>{
      if(command==="list_longform_library")return emptyShelf as never;
      if(command==="open_longform_preview")return header as never;
      if(command==="longform_chapter")return {index:0,start:0,next:null,total_blocks:1,heading:"First",text_blocks:["Body"],art:[
        {resource_id:0,after_text_blocks:0,alt:"First placement",internal_name:"same.png"},
        {resource_id:0,after_text_blocks:0,alt:"Second placement",internal_name:"same.png"}
      ],stripped_external_links:0} as never;
      if(command==="longform_art")return {data_uri:png,width:2,height:3,source_width:2,source_height:3,source_sha256:"b".repeat(64),edition_sha256:sha} as never;
      return undefined as never;
    });
    app=mount(LongformReader,{target:host,props:{onBack:vi.fn()}});
    click("Choose local EPUB");await vi.waitFor(()=>expect(host.textContent).toContain("View original artwork - Second placement"));
    const second=host.querySelector<HTMLButtonElement>('button[data-art-index="1"]')!;
    second.click();flushSync();
    await vi.waitFor(()=>expect(host.querySelector(".lf-art-preview img")?.getAttribute("alt")).toBe("Second placement"));
    expect(ipc).toHaveBeenCalledWith("longform_art",{session:header.session,chapter:0,resourceId:0});
    window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",cancelable:true}));
    await vi.waitFor(()=>expect(document.activeElement).toBe(second));
  });
  it("native picker cancel leaves reader empty and does not request a chapter",async()=>{
    ipc.mockResolvedValue(null as never);
    app=mount(LongformReader,{target:host,props:{onBack:vi.fn()}});
    click("Choose local EPUB");
    await vi.waitFor(()=>expect((host.querySelectorAll("button")[1] as HTMLButtonElement).disabled).toBe(false));
    expect(host.textContent).toContain("Read an EPUB");
    expect(ipc.mock.calls.some(c=>c[0]==="longform_chapter")).toBe(false);
  });
  it("keeps only one selected raster and scopes a stale reader close",async()=>{
    let resolveFirst:(v:unknown)=>void=()=>{};
    let firstOwner="";
    const markers=[{resource_id:0,after_text_blocks:0,alt:"A",internal_name:"a.png"},{resource_id:1,after_text_blocks:1,alt:"B",internal_name:"b.png"}];
    const image={data_uri:png,width:2,height:3,source_width:2,source_height:3,source_sha256:"b".repeat(64),edition_sha256:sha};
    ipc.mockImplementation(async(command,args)=>{
      if(command==="list_longform_library")return emptyShelf as never;
      if(command==="open_longform_preview"){
        firstOwner=(args as {owner:string}).owner; return header as never;
      }
      if(command==="longform_chapter")return {index:0,start:0,next:null,total_blocks:1,heading:"First",text_blocks:["Body"],art:markers,stripped_external_links:0} as never;
      if(command==="longform_art"){
        if((args as {resourceId:number}).resourceId===0)return await new Promise<unknown>(r=>{resolveFirst=r}) as never;
        return image as never;
      }
      return undefined as never;
    });
    app=mount(LongformReader,{target:host,props:{onBack:vi.fn()}});
    click("Choose local EPUB");
    await vi.waitFor(()=>expect(host.textContent).toContain("View original artwork - A"));
    click("View original artwork - A");
    await vi.waitFor(()=>expect(ipc).toHaveBeenCalledWith("longform_art",{session:header.session,chapter:0,resourceId:0}));
    click("View original artwork - B");resolveFirst(image);
    await vi.waitFor(()=>expect(host.querySelectorAll("img").length).toBe(1));
    expect(host.querySelector("img")?.alt).toBe("B");
    const oldOwner=firstOwner;
    if(app){await unmount(app);app=undefined;}
    expect(ipc).toHaveBeenCalledWith("close_longform_preview",{owner:oldOwner});
    app=mount(LongformReader,{target:host,props:{onBack:vi.fn()}});
    click("Choose local EPUB");
    await vi.waitFor(()=>expect(firstOwner).not.toBe(oldOwner));
  });
  it("explicitly saves the current original and reopens by stored digest after remount",async()=>{
    let saved=false;
    const book={sha256:sha,bytes:112,title:"Fictional preview",creators:["Test writer"],language:"en",identifier:null,rights_statement:null,age_suggestion:null};
    ipc.mockImplementation(async(command,args)=>{
      if(command==="list_longform_library")return (saved?{...emptyShelf,books:[book],used_bytes:112}:emptyShelf) as never;
      if(command==="open_longform_preview"||command==="open_longform_library")return header as never;
      if(command==="longform_chapter")return {index:0,start:0,next:null,total_blocks:1,heading:"First",text_blocks:["Original text"],art:[],stripped_external_links:0} as never;
      if(command==="add_longform_library"){
        const a=args as {owner:string;session:string};expect(a.session).toBe(header.session);expect(a.owner).toMatch(/^[a-f0-9-]{36}$/);
        saved=true;return {sha256:sha,duplicate:false} as never;
      }
      return undefined as never;
    });
    app=mount(LongformReader,{target:host,props:{onBack:vi.fn()}});
    await vi.waitFor(()=>expect(host.textContent).toContain("No saved editions yet"));
    expect(ipc.mock.calls.some(c=>c[0]==="add_longform_library")).toBe(false);
    click("Choose local EPUB");
    await vi.waitFor(()=>expect(host.textContent).toContain("Original text"));
    expect(ipc.mock.calls.some(c=>c[0]==="add_longform_library")).toBe(false);
    click("Add to local library");
    await vi.waitFor(()=>expect(host.textContent).toContain("Saved in local library"));
    expect(ipc.mock.calls.filter(c=>c[0]==="add_longform_library")).toHaveLength(1);
    if(app){await unmount(app);app=undefined;}
    app=mount(LongformReader,{target:host,props:{onBack:vi.fn()}});
    await vi.waitFor(()=>expect(host.textContent).toContain("Open saved edition"));
    expect(host.textContent).toContain("stored source metadata, not a fresh verification");
    const savedCard = host.querySelector(".saved-edition-card")!;
    expect(savedCard).not.toBeNull();
    expect(savedCard.querySelector(".saved-edition-cover")).not.toBeNull();
    expect(savedCard.textContent).toContain("Fictional preview");
    expect(savedCard.textContent).toContain("Test writer");
    expect(savedCard.textContent).toContain("en");
    expect(savedCard.textContent).toContain("MiB");
    click("Open saved edition");
    await vi.waitFor(()=>expect(host.textContent).toContain("Original text"));
    expect(ipc).toHaveBeenCalledWith("open_longform_library",{owner:expect.any(String),id:sha});
    expect(ipc.mock.calls.filter(c=>c[0]==="add_longform_library")).toHaveLength(1);
  });
  it("resumes exact saved digest and bounded chapter location without storing private text",async()=>{
    const book={sha256:sha,bytes:112,title:"Fictional preview",creators:["Test writer"],language:"en",identifier:null,rights_statement:null,age_suggestion:null};
    ipc.mockImplementation(async(command,args)=>{
      if(command==="list_longform_library")return {...emptyShelf,books:[book],used_bytes:112} as never;
      if(command==="open_longform_library")return header as never;
      if(command==="longform_chapter"){
        const {index,start}=args as {index:number,start:number};
        return {index,start,next:null,total_blocks:1,heading:index===1?"Second":"First",text_blocks:["Text never persisted in preferences"],art:[],stripped_external_links:0} as never;
      }
      return undefined as never;
    });
    const key="pagemaster.longform.resume.v1";
    localStorage.setItem(key,JSON.stringify({[sha]:{chapter:1,start:0,fraction:.5}}));
    const oldHeight=Object.getOwnPropertyDescriptor(HTMLElement.prototype,"clientHeight")!;
    const oldScroll=Object.getOwnPropertyDescriptor(HTMLElement.prototype,"scrollHeight")!;
    Object.defineProperty(HTMLElement.prototype,"clientHeight",{configurable:true,get(){return this.classList.contains("lf-screen-flow")?250:0;}});
    Object.defineProperty(HTMLElement.prototype,"scrollHeight",{configurable:true,get(){return this.classList.contains("lf-screen-flow")?800:0;}});
    try{
      app=mount(LongformReader,{target:host,props:{onBack:vi.fn(),reduceMotion:true}});
      await vi.waitFor(()=>expect(host.textContent).toContain("Resume saved edition"));
      click("Resume saved edition");
      await vi.waitFor(()=>expect(ipc).toHaveBeenCalledWith("longform_chapter",{session:header.session,index:1,start:0}));
      const flow=host.querySelector<HTMLDivElement>(".lf-screen-flow")!;
      await vi.waitFor(()=>expect(flow.scrollTop).toBe(275));
      click("Previous page");expect(flow.scrollTop).toBe(73);
      await unmount(app);app=undefined;
      const frozen=localStorage.getItem(key)!;const loc=JSON.parse(frozen)[sha];
      expect(loc).toEqual({chapter:1,start:0,fraction:.133});expect(frozen).not.toContain("Text never persisted");
      // An invalid stored cursor falls back without asking the native parser
      // for a nonexistent chapter or block.
      localStorage.setItem(key,JSON.stringify({[sha]:{chapter:999,start:200,fraction:.5}}));
      app=mount(LongformReader,{target:host,props:{onBack:vi.fn()}});
      await vi.waitFor(()=>expect(host.textContent).toContain("Resume saved edition"));
      click("Resume saved edition");
      await vi.waitFor(()=>expect(ipc).toHaveBeenCalledWith("longform_chapter",{session:header.session,index:0,start:0}));
      expect(ipc.mock.calls.some(c=>c[0]==="longform_chapter"&&(c[1] as any)?.index===999)).toBe(false);
    }finally{
      if(oldHeight)Object.defineProperty(HTMLElement.prototype,"clientHeight",oldHeight);
      else Reflect.deleteProperty(HTMLElement.prototype,"clientHeight");
      if(oldScroll)Object.defineProperty(HTMLElement.prototype,"scrollHeight",oldScroll);
      else Reflect.deleteProperty(HTMLElement.prototype,"scrollHeight");
    }
  });
  it("bounds saved edition landing and reaches all six with explicit pages",async()=>{
    const books=Array.from({length:6},(_,i)=>({sha256:String(i).repeat(64),bytes:112,title:"Saved "+(i+1),creators:["Writer"],language:"en",identifier:null,rights_statement:null,age_suggestion:null}));
    ipc.mockImplementation(async command=>command==="list_longform_library"?{...emptyShelf,books,used_bytes:672} as never:undefined as never);
    app=mount(LongformReader,{target:host,props:{onBack:vi.fn()}});
    await vi.waitFor(()=>expect(host.querySelectorAll(".saved-edition").length).toBeGreaterThan(0));
    const originalWidth=window.innerWidth,originalHeight=window.innerHeight;
    Object.defineProperties(window,{innerWidth:{configurable:true,value:1103},innerHeight:{configurable:true,value:651}});
    window.dispatchEvent(new Event("resize"));flushSync();
    const seen=new Set<string>();
    const read=()=>{const rows=Array.from(host.querySelectorAll(".saved-edition"));expect(rows.length).toBeLessThanOrEqual(3);rows.forEach(r=>seen.add(r.querySelector("h3")!.textContent!));};
    read();const next=()=>host.querySelector<HTMLButtonElement>('[aria-label="Next saved editions page"]')!;
    expect(next()).not.toBeNull();
    while(!next().disabled){next().click();flushSync();read();}
    expect(seen.size).toBe(6);expect(host.querySelector<HTMLButtonElement>('[aria-label="Previous saved editions page"]')!.disabled).toBe(false);
    Object.defineProperties(window,{innerWidth:{configurable:true,value:1280},innerHeight:{configurable:true,value:672}});
    window.dispatchEvent(new Event("resize"));flushSync();read();
    Object.defineProperties(window,{innerWidth:{configurable:true,value:originalWidth},innerHeight:{configurable:true,value:originalHeight}});
  });
});


it("renders a long original chapter in vertical-only bounded flow without horizontal paging or truncating text", async () => {
  const text = Array.from({ length: 140 }, (_, i) => "Original paragraph " + i);
  const onBack = vi.fn();
  ipc.mockImplementation(async (command) => {
    if (command === "list_longform_library") return emptyShelf as never;
    if (command === "open_longform_preview") return header as never;
    if (command === "longform_chapter") {
      return {
        index: 0,
        start: 0,
        next: null,
        total_blocks: 140,
        heading: "First",
        text_blocks: text,
        art: [{ resource_id: 0, after_text_blocks: 0, alt: "Exact art", internal_name: "art.png" }],
        stripped_external_links: 0,
      } as never;
    }
    if (command === "longform_art") {
      return {
        data_uri: png,
        width: 2,
        height: 3,
        source_width: 2,
        source_height: 3,
        source_sha256: "b".repeat(64),
        edition_sha256: sha,
      } as never;
    }
    return undefined as never;
  });
  app = mount(LongformReader, { target: host, props: { onBack } });
  click("Choose local EPUB");
  await vi.waitFor(() => expect(host.querySelectorAll(".chapter-text").length).toBe(140));
  const flow = host.querySelector(".lf-screen-flow") as HTMLDivElement;
  expect(flow.scrollWidth).toBeLessThanOrEqual(flow.clientWidth);
  expect(flow.scrollLeft).toBe(0);
  expect(host.querySelector(".screen-nav")).toBeNull();
  expect(host.querySelectorAll(".chapter-text").length).toBe(140);
  expect(host.querySelector(".chapter-text:last-of-type")?.textContent).toBe("Original paragraph 139");
  expect(flow.contains(host.querySelector(".chapter-paper footer"))).toBe(false);

  // Escape closes open artwork preview and restores focus to the marker button; second Escape exits.
  const markerBtn = host.querySelector('button[data-resource-id="0"]') as HTMLButtonElement;
  markerBtn.click();
  flushSync();
  await vi.waitFor(() => expect(host.querySelector(".lf-art-preview img")).not.toBeNull());
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  await vi.waitFor(() => expect(host.querySelector(".lf-art-preview")).toBeNull());
  expect(document.activeElement).toBe(markerBtn);
  expect(onBack).not.toHaveBeenCalled();

  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  expect(onBack).toHaveBeenCalledTimes(1);
});

it("aligns privacy disclosure with local saved place, enforces 18px minimum text size, switches desk themes, and handles ArrowLeft/ArrowRight safely", async () => {
  ipc.mockImplementation(async (command, args) => {
    if (command === "list_longform_library") return emptyShelf as never;
    if (command === "open_longform_preview") return header as never;
    if (command === "longform_chapter") {
      const { index, start } = args as { index: number; start: number };
      return {
        index,
        start,
        next: null,
        total_blocks: 1,
        heading: index === 0 ? "Chapter One" : "Chapter Two",
        text_blocks: [index === 0 ? "Opening text." : "Second chapter text."],
        art: [],
        stripped_external_links: 0,
      } as never;
    }
    return undefined as never;
  });

  app = mount(LongformReader, { target: host, props: { onBack: vi.fn(), reduceMotion: true } });

  // Privacy disclosure no longer contradicts local saved reading place.
  const privacyText = host.querySelector(".privacy")?.textContent ?? "";
  expect(privacyText).toContain(
    "No upload, automatic import, or active web links; when saved to your local library, your reading place stays strictly on this device.",
  );
  expect(privacyText).not.toContain("saved reading progress");

  // Minimum text size floor is strictly 18px and clamped defensively.
  const range = host.querySelector('input[aria-label="Reading text size"]') as HTMLInputElement;
  expect(range.min).toBe("18");
  expect(range.max).toBe("32");
  expect(Number(range.value)).toBeGreaterThanOrEqual(18);
  range.value = "12";
  range.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
  expect(host.querySelector(".font-label span")?.textContent).toBe("18px");

  // Open chapter to verify desk theme switching and ArrowRight/ArrowLeft nav.
  click("Choose local EPUB");
  await vi.waitFor(() => expect(host.textContent).toContain("Opening text."));

  const paper = host.querySelector(".chapter-paper") as HTMLElement;
  expect(paper.dataset.deskTheme).toBe("paper");
  expect(paper.getAttribute("style")).toContain("--lf-font: 18px");

  const themeGroup = host.querySelector('[role="group"][aria-label="Reading desk theme"]')!;
  const themeButtons = Array.from(themeGroup.querySelectorAll("button")) as HTMLButtonElement[];
  expect(themeButtons.map((b) => b.textContent?.trim())).toEqual(["Paper", "Cream", "Dark"]);
  themeButtons[1].click();
  flushSync();
  expect(paper.dataset.deskTheme).toBe("cream");
  expect(themeButtons[1].getAttribute("aria-pressed")).toBe("true");
  themeButtons[2].click();
  flushSync();
  expect(paper.dataset.deskTheme).toBe("dark");
  expect(themeButtons[2].getAttribute("aria-pressed")).toBe("true");

  // ArrowRight/ArrowLeft ignored inside input/select/textarea.
  range.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
  flushSync();
  expect(ipc.mock.calls.filter((c) => c[0] === "longform_chapter")).toHaveLength(1);
  const select = host.querySelector("select")!;
  select.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
  flushSync();
  expect(ipc.mock.calls.filter((c) => c[0] === "longform_chapter")).toHaveLength(1);

  // ArrowRight advances chapter when focus is outside interactive controls.
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true }));
  await vi.waitFor(() => expect(host.textContent).toContain("Second chapter text."));
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", cancelable: true }));
  await vi.waitFor(() => expect(host.textContent).toContain("Opening text."));
});
