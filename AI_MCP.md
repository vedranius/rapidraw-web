# RapidRAW Web kao MCP server za AI

RapidRAW Web je **MCP server** (Model Context Protocol). Bilo koja AI aplikacija koja podržava MCP (Claude Code,
Claude Desktop, Cursor, VS Code, Windsurf, Codex, Gemini CLI…) može kroz njega potpuno uređivati fotografije u
RapidRAW-u: pregledati biblioteku, pogledati render fotografije, mijenjati bilo koji slider i pokretati sve
naredbe AI Editora (maske, AI maske, denoise, HDR, panorama, focus stacking, krop, lens, stilovi, LUT, preseti,
ocjene, oznake, culling i izvoz). Uz server dolaze **skillovi**: recepti za tipične situacije (koncert, portret,
HDR, panorama, visoki ISO, noir, editorial, izvoz za mreže, culling) koje AI može slijediti.

Sve je nedestruktivno: promjene idu u sidecar datoteke, originali se nikad ne mijenjaju, a svako pokretanje ima
undo.

---

## 1. Brzi početak

1. Pokreni **RapidRAW Web Bridge** kao i inače (server je uključen automatski, na istom portu: `http://<server>:8780/mcp`).
2. U RapidRAW Webu otvori **AI Editor → AI clients (MCP)**. Tamo su adresa, token i gotove konfiguracije za
   kopiranje za svaki AI klijent.
3. Ostavi RapidRAW Web otvoren u pregledniku: naredbe AI Editora (`rapidraw_run`) izvršavaju se u tom tabu, pa
   vidiš svaku promjenu uživo. Pregled, čitanje i slideri rade i bez otvorenog taba.

### Claude Code (preporučeno: plugin sa svim skillovima)

```bash
claude plugin marketplace add vedranius/rapidraw-web
claude plugin install rapidraw@rapidraw-web
```

ili unutar Claude Codea: `/plugin marketplace add vedranius/rapidraw-web`, pa `/plugin install rapidraw@rapidraw-web`.
Plugin dodaje MCP vezu i sve skillove odjednom; ažurira se s `claude plugin marketplace update rapidraw-web`.
Ako RapidRAW Web nije na istom računalu, prije pokretanja postavi:

```bash
export RAPIDRAW_MCP_URL=http://192.168.1.20:8780/mcp
export RAPIDRAW_MCP_TOKEN=<token iz AI Editor → AI clients>
```

Samo MCP server, bez plugina:

```bash
claude mcp add --transport http rapidraw http://localhost:8780/mcp --header "Authorization: Bearer <token>"
```

### Claude Desktop, Codex, Gemini CLI i drugi stdio klijenti

```json
{ "mcpServers": { "rapidraw": { "command": "npx",
  "args": ["-y", "mcp-remote", "http://localhost:8780/mcp", "--header", "Authorization:Bearer <token>"] } } }
```

(Claude Desktop: *Settings → Developer → Edit Config*. Treba Node.js. Za `http://` adresu na drugom računalu
dodaj `--allow-http`.) Skillove za Claude.ai / Claude Desktop preuzmi kao `.zip` u **AI clients → Download skills**
i učitaj u *Settings → Capabilities → Skills*.

### Cursor, VS Code, Windsurf i drugi HTTP klijenti

```json
{ "mcpServers": { "rapidraw": { "url": "http://localhost:8780/mcp",
  "headers": { "Authorization": "Bearer <token>" } } } }
```

---

## 2. Alati

| Alat | Što radi | Treba otvoren tab |
|---|---|---|
| `rapidraw_status` | radi li RapidRAW, biblioteka, opterećenje servera, poslovi, vision model, koji model za koji posao | ne |
| `rapidraw_list_images` | fotografije u mapi (ocjena, zastavica, boja, tagovi, RAW, uređeno), po stranicama i s filtrima (`flag`, `color`, `minRating`, `ext`, `pathsOnly`) | ne |
| `rapidraw_get_edit` | trenutno uređivanje, samo vrijednosti različite od zadanih (malo tokena) | ne |
| `rapidraw_preview` | render s GPU-a kao JPEG (`maxEdge`), može prikazati i patch bez spremanja | ne |
| `rapidraw_apply_adjustments` | deep-merge patcha bilo kojih adjustmenta (slideri, krivulje, HSL, color grading, maske); vrijednosti izvan raspona se odbijaju | ne |
| `rapidraw_process` | **posao**: maske, denoise po izmjerenom šumu, export, automatska provjera i jedan popravak svake fotke | ne |
| `rapidraw_analyze` | **posao**: šum svake fotke i koliko bi trajala svaka od 4 brzine | ne |
| `rapidraw_export` | **posao**: export sa spremljenim uređivanjima i provjerom datoteka; formati, prostori boja, HDR, vodeni žig, postojeće datoteke (vidi poglavlje 4) | ne |
| `rapidraw_merge` | **posao**: spaja više fotki iste scene (burst denoise, panorama, HDR, duga ekspozicija, focus stack) i traži u mapi fotke za spajanje (vidi poglavlje 4) | ne |
| `rapidraw_ai_mask` | **posao**: AI maska (subjekt, lice, nebo, prednji plan, tekst) na mnogo fotki, ista maska se zamjenjuje | ne |
| `rapidraw_erase` | **posao**: Quick Erase bez taba: makne ruku, mobitel, stalak ili znak (pravokutnik ili poligon u udjelima 0..1 slike iz `rapidraw_preview`), nađe cijeli objekt u pravokutniku; brisanja se mogu i maknuti (`remove`) | ne |
| `rapidraw_ai_review` | **posao**: jeftini vision model na serveru (Claude Haiku ili Gemini Flash) ocjenjuje granične fotke | ne |
| `rapidraw_video` | video (reel, story, slideshow) od fotki i klipova: RapidRAW projekt `.rrproj` i MP4; rezovi na ritam glazbe, 3D pokret, natpisi, titlovi iz govora (vidi [poglavlje 7](#7-video-reel-od-fotki-i-klipova)) | ne |
| `rapidraw_job` | stanje posla, `wait` (do 50 s), `cancel`, `resume`, `undo`, `list` | ne |
| `rapidraw_rank` | boduje cijelu mapu AI cullingom (kompozicija, svjetlo, oštrina, scena), izbacuje duplikate iz burstova i mutne, vraća najboljih N s ISO-m; s `aesthetic` ocjenjuje i samu sliku (vidi dolje) | ne |
| `rapidraw_set_library` | oznaka pick/reject, zvjezdice, boja, tagovi za više fotki odjednom (`includePairs`: i JPG para RAW-a) | ne |
| `rapidraw_library` | pretraga cijelog kataloga po EXIF-u, ocjeni, ključnim riječima i tekstu, popis vrijednosti (datumi, aparati, mjesta), indeksiranje mape, duplikati s prijedlogom koji ostaje | ne |
| `rapidraw_albums` | albumi, pametni albumi i grupe: popis, sadržaj, izrada, dodavanje, micanje, preimenovanje, brisanje albuma (nikad fotki) | ne |
| `rapidraw_metadata` | naslov, opis, autor, copyright, mjesto i ključne riječi za cijeli set odjednom | ne |
| `rapidraw_keywords` | stablo ključnih riječi (izrada, preimenovanje, premještanje, spajanje); **posao**: prijedlozi za fotke | ne |
| `rapidraw_snapshots` | snimke stanja uređivanja, varijante, usporedba (i slikom), vraćanje, povijest, virtualne kopije | ne |
| `rapidraw_commands` | katalog naredbi AI Editora i (s `reference: true`) svi ključevi i rasponi | ne |
| `rapidraw_run` | plan naredbi AI Editora, korak po korak, sa snapshotom za undo (`async`: vraća jobId) | **da** |
| `rapidraw_undo` | vraća sidecare na stanje prije `rapidraw_run` | **da** |
| `rapidraw_studio` | **posao**: gotova koncertna slika u jednom pozivu (RapidRAW, PhotoCraft, GIMP i Blender), JPEG i slojeviti PSD | ne |
| `rapidraw_apps` | koji su programi i MCP serveri dostupni, razgovor s njima, GIMP filteri, format vlastitog recepta | ne |
| `rapidraw_skills` | popis skillova ili cijeli recept jednog skilla | ne |
| `rapidraw_install_skills` | instalira skillove s gita ili URL-a na server | ne |

Skillovi su dostupni i kao **MCP prompti** (u Claude Codeu npr. `/mcp__rapidraw__concert-hero`) i kao resursi
(`rapidraw://skills/<id>`, `rapidraw://reference/adjustments`).

Primjer: *"Otvori zadnji koncert iz biblioteke, odšumi, podigni pjevača +0.3 EV maskom subjekta, topliji look,
pokaži mi prije i poslije."* AI tada zove `rapidraw_list_images` → `rapidraw_preview` → `rapidraw_run`
(`photo.denoise`, `photo.ai-mask`, `photo.prompt-style`) → `rapidraw_preview`.

Primjer za cijelo snimanje: *"Pregledaj sve fotke s koncerta u mapi Koncerti/2026-11-08, odaberi najboljih 50,
obradi ih ujednačeno, napravi denoise gdje je ISO visok i označi ih kao picked."* AI tada koristi skill
`concert-best-of`: `rapidraw_rank` (top 50) → `rapidraw_run` na svih 50 (`photo.auto-tone`, `photo.denoise` samo za
visoki ISO, `photo.prompt-style`) → `rapidraw_set_library` s `flag: "pick"` → nekoliko `rapidraw_preview` za
provjeru. Analiza velike mape traje (svaka datoteka se dekodira), pa je za stotine RAW-ova normalno nekoliko minuta.

**Estetska ocjena (`aesthetic`)**. `rapidraw_rank` sam po sebi mjeri samo tehniku (oštrina, ekspozicija, oči). S
`aesthetic: "concert"` (ili `general`, `portrait` za portrete i vjenčanja, `sport`, `landscape`) lokalni CLIP model
usporedi svaku fotku s opisima dobrih i loših kadrova te scene:

- Pomiče tehničku ocjenu za najviše ±0.15, i kod izbora najbolje fotke u burstu i u ukupnom poretku. Mutna fotka i
  zatvorene oči uvijek dobiju najveći odbitak, pa ih lijep kadar ne može spasiti.
- Prepoznaje zaklonjenog izvođača (ruke, mobiteli, glave), leđa, praznu ili pretamnu binu. **Ne** razlikuje dva dobra
  izraza lica ni nagnut horizont, a odrezanu glavu često propusti. Za sport je najslabija. Za takve fotke služi
  `rapidraw_ai_review`.
- Zadano je isključena. Prvo korištenje preuzima CLIP model (oko 600 MB, isti koji koriste prijedlozi ključnih riječi).
- Fotka se ne dekodira dvaput, a CLIP obrađuje jednu po jednu (oko 0.1 s po fotki na 4 jezgre).
- Odgovor po fotki ima `score` (ukupno), `technical` i `aesthetic` (0 do 1). Ako CLIP ne radi, poredak ostaje tehnički, a
  razlog piše u `aestheticNote`.

### Biblioteka, albumi, metapodaci i snimke stanja

**Pretraga.** Katalog radi nad mapama koje su mu dodane. `rapidraw_library {action: "index"}` doda mapu (zadano:
fotobiblioteku) kao "Add folder" u aplikaciji i čita je u pozadini; bez toga se može pretraživati samo zadana mapa
(`folder`), a pametni albumi i popisi vrijednosti ne rade. Sintaksa (ista kao u tražilici aplikacije):

```
type:raw iso>=3200 taken:2026-11-08              svi uvjeti vrijede
(rating>=4 OR flag:pick) -flag:reject            OR velikim slovima, minus negira
folder:"2026-11 Kreator" kw:"Bands|Kreator"      ključna riječ kao putanja
focal:70..200 shutter<1/500 lens:50-140          rasponi, tekst sadrži
taken>30d  added:7d  edited:no  caption:tekst    starije od 30 dana, zadnjih 7 dana
```

Nepoznato polje RapidRAW traži kao običan tekst; alat to javi u `warnings`.

**Duplikati** (`action: "duplicates"`): grupe s istim podacima slike, uz `keep` i razlog (`why`). Prvo odlučuje rad na fotki
(oznaka, uređivanje, ocjena, album), zatim mapa i ime. Grupe s `review` nisu jasne (obje kopije uređene, ista snimka
u drugoj datoteci). Ništa se ne briše; `reject: true` samo stavi oznaku reject na ostale kopije jasnih grupa s te
stranice, a `undo` je vraća.

**Potpis i opis cijelog seta** jednim pozivom; upisuje se u sidecar i u svaki kasniji export:

```json
{"action": "write", "folder": "/foto/2026-11-08 Kreator", "query": "flag:pick", "title": "Kreator",
 "caption": "Kreator, Tvornica kulture, Zagreb, 8. 11. 2026.", "creator": "Ime Prezime", "copyright": "© 2026 Ime Prezime",
 "venue": "Tvornica kulture", "city": "Zagreb", "country": "Croatia", "countryCode": "HRV",
 "addKeywords": ["Bands > Kreator"], "perPhoto": {"/foto/2026-11-08 Kreator/DSCF1234.RAF": {"caption": "Mille Petrozza"}}}
```

**Snimke stanja.** `create` spremi trenutno uređivanje ("Before") jedne fotke ili seta, s `variants` i do 8 varijanti bez
promjene fotke; `compare` s `preview: true` pokaže dva stanja; `restore` prvo sam spremi stanje prije vraćanja, pa se
uvijek može natrag. `copy` napravi virtualnu kopiju: putanja `<datoteka>?vc=<id>` radi u svim alatima.

**Vraćanje.** Upis metapodataka, brisanje albuma ili snimke te promjene ključnih riječi vraćaju `undoId`; `{action: "undo", undoId}`
istog alata vraća staro (čuva se zadnjih 60, u mapi `mcp-undo` konfiguracije).

**Disk koji nije spojen.** Njegove fotke se i dalje mogu tražiti (`offline: true`), ali promjene se odbiju prije nego
išta bude zapisano, s porukom koji disk nedostaje. Nakon spajanja RapidRAW ga primijeti u roku od minute
(`{action: "status", seconds: 50}` čeka).

### AI efekti bez otvorene kartice

Magla (`fogEnabled`), relight (`relightEnabled` i `relightLights`), zamućenje pozadine (`lensBlurEnabled`), motion blur s dubinom, RapidRes (`aiUpscaleEnabled`) i Shake Reduction (`shakeReductionEnabled`) obična su polja uređivanja: upiši ih s `rapidraw_apply_adjustments` ili `rapidraw_process`. RapidRAW ih izračuna pri prvom `rapidraw_preview` ili izvozu. Ako izračun traje dulje od 45 s, pregled stigne bez efekta i to piše u odgovoru, a sljedeći poziv ga pokaže. Efekt iz nespremljenog prijedloga (`adjustments` u pregledu) ne vidi se, jer se računa samo za spremljeno uređivanje.

AI maske imaju `invert` (sve osim odabranog) i vrstu `depth` (raspon udaljenosti, 0 je najdalje, 100 najbliže). Primjer, oštar izvođač i zoom u pozadini:

```json
{"paths": ["/foto/A.RAF"], "type": "foreground", "invert": true, "name": "Zoom", "patch": {"motionBlurType": "zoom", "motionBlurAmount": 40, "motionBlurLayer": "panning"}}
```

Gotovi recepti su u skillu *stage-atmosphere*. Bez grafičke kartice Shake Reduction i RapidRes na punoj fotografiji traju minutama.

### Sigurnost

- Rizični koraci (`library.export`, `settings.reset`, `app.setting`) odbijaju se bez `allowRisky: true`, pa ih AI
  mora izričito zatražiti (i pitati tebe).
- Brisanje albuma, ključne riječi, snimke stanja ili virtualne kopije također traži `allowRisky: true`. Fotke se ovim
  alatima ne mogu obrisati.
- Putanje izvan mapa s fotografijama se odbijaju; nepoznate naredbe i nepoznati adjustment ključevi također.
- **Token**: programi na istom računalu ne trebaju token. Sve ostalo (drugo računalo, reverse proxy ili tunel
  poput `tailscale serve` ili cloudflared, preglednik) treba `Authorization: Bearer <token>` (ili `?token=`).
  Token se generira pri prvom pokretanju i čuva u konfiguraciji relaya; zadaje se s `RR_MCP_TOKEN`.
  `RR_MCP_REQUIRE_TOKEN=1` traži token uvijek, `RR_MCP=0` isključuje server.
- Web stranice ne mogu doći do servera (provjera `Origin`).

---

## 3. Skillovi

Skill je Markdown datoteka s frontmatterom (`name`, `description`), isti format kao Agent Skills (`SKILL.md`).
RapidRAW ih koristi na dva mjesta: u AI Editoru u aplikaciji i kroz MCP za vanjske AI klijente.

- Ugrađeni recepti su u `src/agent/skills/*.md`; `node rrweb/mcp/generate.mjs` iz njih radi
  `plugins/rapidraw/skills/<id>/SKILL.md` (Claude Code plugin) i `rrweb/relay/mcp-data.json` (server). CI
  provjerava da su usklađeni.
- **Instalacija iz aplikacije**: *AI Editor → AI clients → Install / update all RapidRAW skills* instalira sve
  skillove iz ovog repozitorija (ponovni klik ih ažurira). U polje se može upisati i bilo koji drugi izvor:
  `owner/repo`, `https://github.com/owner/repo/tree/main/skills`, bilo koji git URL (`https://`, `ssh://`) ili
  izravan URL `.md` datoteke. Traže se sve `SKILL.md` datoteke i `.md` datoteke u `skills/` mapama.
- Instalirani skillovi spremaju se na serveru (`<konfiguracija relaya>/skills`), vide se u kartici *Skills* AI
  Editora (oznaka *installed*), kao MCP prompti, i zamjenjuju ugrađeni skill istog imena.
- AI klijent ih može instalirati i sam: `rapidraw_install_skills`.

Vlastiti skill za AI klijente:

```markdown
---
name: wedding-soft
description: Mekan, svijetao vjenčani look sa zaštitom kože.
metadata:
  title: "Wedding Soft"
  triggers: "vjenčanje, wedding, mladenka"
  rapidraw-commands: "photo.inspect, photo.auto-tone, photo.ai-mask, settings.patch"
---

1. Pregledaj fotografiju i histogram...
```

---

## 4. Obrada cijelog snimanja (headless poslovi)

Sve teže radi na serveru, bez preglednika, kao **posao**: alat odmah vrati `jobId`, a `rapidraw_job
{action: "wait"}` čeka do 50 s po pozivu (ispod timeouta AI klijenata). Istovremeno radi jedan teški posao, do 6
ih čeka u redu; ako je red pun, odgovor je "busy" s vremenom za ponovni pokušaj. Poslovi se pamte u
`<konfiguracija>/mcp-jobs.json`: nakon restarta prekinuti posao se nastavlja s `action: "resume"` (samo s fotkama
koje nije završio), a `action: "undo"` vraća uređivanja koja je posao promijenio. Dok posao radi, pozadinski AI
posao za druge fotke čeka.

**Četiri brzine** (`mode` u `rapidraw_process`; AI mora pitati koju želiš, `rapidraw_analyze` daje stvarna vremena
za te fotke, a server s vremenom uči svoju brzinu):

| `mode` | Što radi |
|---|---|
| `none` | vrlo brzo: bez denoisea (samo šum boje na jako šumnim fotkama) |
| `bm3d` | brzo: BM3D na svakoj fotki kojoj treba |
| `mixed` | sporije: po fotki prema izmjerenom šumu: ništa za čiste, BM3D za umjeren šum, AI za jak |
| `ai` | vrlo sporo: AI na svakoj fotki kojoj treba |

Čiste fotke nikad ne dobiju AI denoise. Šum se mjeri na renderu bez noise reductiona (Immerkær, razine 0..255 na
2048 px); pragovi su `thresholds: {low: 1.2, high: 3.0}`. Za export manji od fotke AI denoise se radi na dvostrukoj
veličini exporta (`fastDenoise`), ne na punih 26 MP.

**Automatska provjera** svake izvezene datoteke: bijela ili crna slika, "zgnječen" subjekt u sredini, pravilna
mreža (šavovi pločica denoisea), denoise bez učinka. S `autoFix` se fotka jednom popravi (ekspozicija, sjene,
drugi denoise) i izveze ponovno; što ostane, vidi se u `problems` sažetka.

**Opcije exporta** (`rapidraw_export` i `export` u `rapidraw_process`; bez njih je sve kao dosad: JPEG 90, sRGB,
metapodaci ostaju, ništa se ne prepisuje):

| Opcija | Vrijednosti |
|---|---|
| `format`, `quality` | `jpeg`, `png`, `tiff` (`tiffBitDepth` 8 ili 16), `webp`, `jxl` (100 je bez gubitaka), `avif` (samo sRGB, bez izbora kvalitete i bez metapodataka), `cube` (LUT) |
| `colorSpace` | `srgb`, `displayP3`, `adobeRgb`, `proPhotoRgb`, `rec2020` |
| `hdr`, `hdrHeadroom` | JPEG s gain mapom (na običnom ekranu izgleda normalno, na HDR ekranu svjetla sjaje) ili JPEG XL u Rec. 2020 PQ |
| `longEdge` ili `resize` | duža stranica, ili kraća stranica, širina, visina |
| `metadata`, `dpi` | `keep`, `removeGps`, `strip` |
| `filenameTemplate` | `{original_filename}`, `{sequence}`, `{sequence:4}`, `{YYYY}{MM}{DD}`... (redni broj ide po redoslijedu `paths`) |
| `onConflict` | `createUnique` (zadano), `skip`, `overwriteIfChanged` (ponovno izveze samo promijenjene fotke, za ažuriranje galerije), `overwrite`. U mapu s originalima prepisivanje se odbija |
| `watermark`, `border`, `pad` | tekst ili logo, okvir, dopuna do omjera (npr. `4:5` za Instagram) |
| `alsoOriginal`, `exportMasks`, `preserveFolders` | i verzija prije uređivanja, maske, iste podmape kao kod originala |
| `estimate` | ništa ne izvozi, samo procijeni ukupnu veličinu |

S okvirom ili dopunom, i za AVIF koji server ne zna pročitati, provjera gleda razvijenu fotku (samo svjetlinu), što
piše u `qa.checked: "preview"`. LUT se ne provjerava. Izoštravanje pri exportu RapidRAW nema.

**Spajanje fotki (`rapidraw_merge`)**. Originali ostaju netaknuti; nova datoteka se sprema pokraj prve fotke: DNG iz
RAW-ova (uređuje se kao RAW), 16-bitni TIFF iz ostalih.

- `burstDenoise`: 2 do 64 fotke istog bursta u jednu čistu. Za ISO 6400 i više to je najčišći rezultat: 4 fotke
  prepolove šum i ništa ne izmisle. Ono što se miče i svjetlo na sceni uzimaju se iz najoštrije fotke (`reference`), pa smeta manje ako se reflektori pale. `noise` u sažetku pokazuje šum prije i
  poslije. RapidRAW spojeni DNG ne izoštrava pri razvijanju kao RAW, pa mu po potrebi dodaj malo oštrine.
  Boje i kontrast kreću kao na pojedinoj fotki, jer DNG nosi JPEG iz aparata od najoštrije fotke (`cameraMatch`). DNG iz
  ostalih spajanja ga nema, pa kreće blaži i s nešto drugačijim bojama. Izvođač koji se jako miče uzet je iz jedne
  fotke i ima njezin šum: tada je bolje denoisati jednu fotku.
- `panorama`: `projection`, `boundaryWarp`, `exposureCompensation`; `hdr`: bracket; `longExposure`: burst u tragove
  svjetla; `focusStack`: `method` `detail` ili `smooth`.

Tijek: `find` pretraži mapu po vremenu i ekspoziciji (burstovi, bracketi, moguće panorame), prijedloge provjeri na malim
verzijama i ništa ne spaja. `preview` napravi pregled, i to za najviše 4 različite postavke (`variants`), a `show` ga vrati
kao slike. `merge` s `jobId` pregleda sprema bez ponovne analize ako je pregled mlađi od 10 minuta. `copyEditFrom` na
rezultat prenosi izgled jedne od fotki (bez maski, izreza i denoisea). RapidRAW drži samo jedno spajanje odjednom: ako je
prozor za spajanje otvoren u pregledniku, AI dobije poruku da pričeka, i obratno. Prekid i greška uvijek oslobode
memoriju.

```
rapidraw_merge {action: "find", folder: "/photos/2026-11-08", kinds: ["burst", "panorama"]}
rapidraw_merge {action: "preview", kind: "burstDenoise", paths: [...8 fotki]}
rapidraw_merge {action: "show", jobId: "j..."}
rapidraw_merge {action: "merge", jobId: "j...", copyEditFrom: "/photos/2026-11-08/DSCF1234.RAF"}
```

Focus stack se ne može prepoznati iz EXIF-a, a satovi dviju kamera se ne usklađuju. Spajanje je teško za procesor i
memoriju: na testnom računalu (4 jezgre, bez grafičke kartice) dva RAW-a od 21 MP trajala su 51 s uz oko 4 GB memorije.

**Delegiranje po vrsti posla.** Server sam šalje svaki posao modelu koji mu odgovara, a glavni model sesije
(npr. Opus u Claude Codeu) čita samo sažetke:

| Posao | Alat | Model (zadano) | Bez AI providera na serveru |
|---|---|---|---|
| culling stotina fotki | `rapidraw_rank` (lokalno, besplatno), pa `rapidraw_ai_review` samo za granične | `cull`: Haiku / Gemini Flash | subagent `photo-culler` |
| plan uređivanja seta | `rapidraw_ai_plan` (3 do 8 uzoraka, plan se provjerava, ništa se ne sprema) | `plan`: Sonnet / Gemini Pro | subagent `edit-planner` |
| fotke koje ni nakon popravka ne prolaze provjeru | `rapidraw_process {rescue: true}` (do `rescueLimit` fotki po poslu) | `rescue`: Opus / Gemini Pro | subagent `photo-rescuer` |

Modeli se mijenjaju s `RR_MODEL_CULL`, `RR_MODEL_PLAN`, `RR_MODEL_RESCUE` ili `"models"` u konfiguraciji relaya.

**Plaća pretplata, ne API.** Zadano server koristi **Claude Code CLI prijavljen tvojim Claude planom** (Pro/Max):
instaliraj `claude` na server i jednom se prijavi (`claude`, pa `/login`). Ako `claude` nije instaliran, koristi
**Gemini CLI** prijavljen Google računom. CLI se pokreće bez ijednog API ključa u okruženju, a ako bi ipak
koristio API ključ (npr. iz svojih postavki), poziv se prekida. Plaćanje po tokenu postoji samo ako ga izričito
odabereš: `RR_AI_PROVIDER=anthropic` uz `ANTHROPIC_API_KEY` ili `RR_AI_PROVIDER=gemini` uz `GEMINI_API_KEY`.
`rapidraw_status` pokazuje providera i `billing` ("subscription" ili "API"). Ako CLI nije na PATH-u servisa,
postavi `RR_CLAUDE_BIN` ili `RR_GEMINI_BIN`. Fotke napuštaju server samo kao previewi do 1024 px (culling 640 px),
i to samo prema odabranom provideru.

Plugin donosi skill `concert-processing` s cijelim postupkom i tri subagenta za klijente bez AI-a na serveru.

**Brzina i opterećenje:**

- AI (ONNX) koristi sve jezgre osim dvije (`RR_AI_THREADS` mijenja broj). Linux servis ima `Nice=5` i
  `CPUWeight=70`, pa desktop i SSH ostaju responzivni.
- NVIDIA GPU za AI denoise i maske: instaliraj `onnxruntime-gpu` (CUDA 12) i pokreni s
  `ORT_DYLIB_PATH=/put/do/libonnxruntime.so`; RapidRAW sam koristi CUDA ako je dostupna (`RR_AI_CUDA=0` isključuje,
  `RR_AI_CUDA_DEVICE` bira karticu).
- Previewi preko MCP-a renderiraju se najviše dva odjednom (`RR_MCP_PREVIEWS`).

---

## 5. PhotoCraft: slojevi, kompoziti i efekti

RapidRAW razvija RAW i radi globalne i maskirane korekcije. Za ono što traži slojeve (dvostruka ekspozicija,
spajanje više fotografija, zoom-burst oko oštrog izvođača, sjaj snopova svjetla, tekst, naslovnice, posteri)
AI klijent koristi i [PhotoCraft](https://github.com/storytold/photocraft), open-source slojevni editor s
vlastitim MCP serverom (`photocraft-cli mcp`, bez prozora). Skill `photo-studio` iz plugina odlučuje kamo ide
koji posao i kako se predaje datoteka; `stage-looks` ima izglede i recepte.

- **Redoslijed je uvijek RapidRAW pa PhotoCraft.** RapidRAW izveze 16-bitni TIFF (sRGB, s EXIF/IPTC/XMP) u
  mapu za predaju, PhotoCraft ga otvori, radi u slojevima i spremi `.pcraft` (ili `.psd`) master i JPEG.
  JPEG se nikad ne koristi kao međukorak (8 bita, trake u tamnim dijelovima pozornice).
- **Postavljanje (Linux):** `rrweb/photocraft/setup.sh --root ~/Pictures --out ~/Pictures/studio`. Koristi
  `photocraft-cli` s PATH-a ili instalira izdanje u `~/.local/opt/photocraft` (bez sudo), pa ga prijavi u Claude
  Code kao MCP server `photocraft`. PhotoCraft čita samo mape iz `--root` i piše samo u `--out`. Postojeći unos
  `photocraft` mijenja tek s `--force`.
- **Metapodaci:** ako izvoz iz PhotoCrafta nema EXIF, skill ga kopira iz RapidRAW TIFF-a s `exiftool`
  (paket `perl-image-exiftool` na Archu/CachyOS-u).
- **Stage Fire & Ice** (`stage-fire-ice`) je ugrađeni look za rock i metal koncerte, izmjeren na stotinjak
  objavljenih koncertnih fotografija: svjetlo svedeno na dvije boje (vatreno narančasto-crvena i ledeno
  cijan), tamni ton s mekim podom crnih, topli svjetli tonovi sa sjajem, hrapava lica, dubok vinjet i
  zoom-burst rub. Radi i u AI Editoru u aplikaciji i kroz MCP (`rapidraw_process` za cijelu galeriju).

---

## 6. Studio: gotova koncertna slika u jednom koraku

Desni klik na fotku → *Productivity → Studio*, odabereš jedan ili više izgleda i klikneš *Create picture*. AI klijentu
je dovoljno reći npr. *"Napravi od ove fotke nešto ludo za objavu, stil Inferno i Prism"*.

| Program | Što radi u Studiju |
|---|---|
| RapidRAW | razvija RAW (16 bita), AI maskom nalazi izvođača, mjeri boje svjetla na pozornici |
| [Blender](https://www.blender.org) 4.2+ | snopovi svjetla u dimu, iskre, 3D slova s imenom benda |
| [GIMP](https://www.gimp.org) 3 | prizma, glitch, raster za plakat, zoom i drugi filteri |
| [PhotoCraft](https://github.com/storytold/photocraft) 0.23+ | slaže slojeve s maskama i sprema JPEG i PSD |

Izgledi: `stadium-beams`, `inferno`, `prism`, `ghost-echo`, `headliner` (treba ime benda), `glitch`, `neon-outline`,
`gig-poster`, `zoom-burst`.

- **Instalacija programa (Linux):** `rrweb/studio/setup.sh` na računalu na kojem radi RapidRAW Web (PhotoCraft u tvoju
  mapu, GIMP i Blender preko Flatpaka ili s `--system` preko paketa sustava). `--check` samo pokazuje stanje. Programi
  se nađu sami, bez ponovnog pokretanja. Bez Blendera ili GIMP-a rade izgledi kojima taj program ne treba.
  Druga putanja: `RR_PHOTOCRAFT_BIN`, `RR_GIMP_BIN`, `RR_BLENDER_BIN`. `RR_BLENDER_DEVICE=cpu` isključuje GPU.
- **Original i uređivanje ostaju isti.** Slike idu u mapu `Studio` pokraj fotke i ništa se ne prepisuje. Već uređena
  fotka zadržava svoje uređivanje, neuređena dobije ton izgleda.
- **Šum** se kod šumovitih fotki uklanja sam, samo na novoj slici (`denoise: "keep"` to isključuje).
- **Veličina:** PSD sa slojevima ima 100 do 200 MB po slici. Isključi ga u panelu ili s `master: "none"` kad radiš cijelu
  seriju.
- **Vlastiti izgled:** AI klijent ga može složiti sam (`rapidraw_apps {action: "recipe"}` opisuje format). Recept su
  samo podaci: ne može pokrenuti kod ni pisati izvan radne mape.
- **Drugi MCP serveri** (ComfyUI, Krita i ostali) dodaju se na serveru u `<konfiguracija relaya>/mcp-apps.json`, u
  istom obliku kao kod AI klijenata. AI ih tada zove kroz `rapidraw_apps`. Preko mreže ili preglednika se ne mogu
  dodati, jer takav unos pokreće program na serveru. Dodaj samo servere kojima vjeruješ: AI klijent može zvati sve
  njihove alate.

  ```json
  { "mcpServers": { "comfy": { "command": "comfy-mcp" }, "krita": { "url": "http://127.0.0.1:9000/mcp" } } }
  ```
- Ovo su kompoziti: svjetlo, iskre i slova nisu bili na pozornici. Napiši to kad ih objaviš uz reportažu.

---

## 7. Video: reel od fotki i klipova

`rapidraw_video` koristi RapidRAW-ov video editor bez otvorenog taba. AI klijentu je dovoljno reći npr. *"Od ovih 12
fotki i 2 klipa složi reel 9:16 od 20 sekundi na ovu pjesmu, na kraju ime benda"*.

| `action` | Što radi |
|---|---|
| `probe` | duljina, veličina, fps i zvuk klipova; tempo i ritam glazbe |
| `create` | novi projekt `.rrproj` pokraj prve fotke (par sekundi) |
| `preview` | nekoliko gotovih kadrova projekta, ili traka kadrova iz klipa ili gotovog videa |
| `read` | što je na vremenskoj traci, i u projektu koji si sam složio |
| `export` | **posao**: MP4 pokraj projekta, s `cancel` i `resume` |
| `captions` | **posao**: govor u titlove, kao novi projekt; za sam klip vraća tekst s vremenima |
| `status` | koji enkoderi rade, je li model za govor preuzet |

```json
{ "action": "create", "format": "9:16", "length": 20, "paths": ["/foto/a.jpg", "/foto/b.jpg", "/foto/klip.mp4"],
  "music": { "path": "/foto/pjesma.mp3" }, "titles": [{ "text": "IME BENDA", "start": -3 }] }
```

- **Fotke** ulaze sa svojim RapidRAW uređivanjem. `adjustments` na pojedinoj stavci vrijede samo u videu.
- **Pokret:** Ken Burns (zadano), `camera` (3D pokret s dubinom, dubina se računa jednom po fotki) ili `sweepLeft` i
  `sweepRight` (klizi preko široke fotke, dobro za ležeće fotke u 9:16).
- **Kadar:** kad bi u formatu nestalo više od 40 % slike, cijela slika stoji na zamućenoj pozadini. S `focus: [x, y]`
  se umjesto toga reže oko te točke, npr. oko lica pjevača.
- **Glazba:** rezovi padaju na dobe, zvuk klipova se utiša, a glazba na kraju stiša. Koristi glazbu koju smiješ objaviti.
- **Titlovi iz govora:** model (oko 650 MB, 25 europskih jezika) preuzima se kod prvog korištenja i radi na serveru.
  Pjevanje preko glasne glazbe ne prepoznaje pouzdano.
- **Ništa se ne prepisuje i ne objavljuje.** Ako ime postoji, nova datoteka dobije broj (`Gig 2.mp4`).
- **Uređivanje rukom:** `.rrproj` se otvara u RapidRAW **desktop** aplikaciji. U RapidRAW Webu (preglednik) video editor
  nije dostupan, tamo se video slaže i mijenja samo preko AI klijenta.
- Bez pravog GPU-a render je spor. Samo SDR.

---

## 8. Kako radi

```
AI klijent ──MCP (HTTP POST /mcp, JSON-RPC)──▶ relay (rrweb/relay/mcp.mjs)
                                                 ├─▶ bridge (RapidRAW backend, GPU): pregled, čitanje, slideri
                                                 └─▶ otvoreni RapidRAW Web tab (src/agent/McpHost.tsx):
                                                     izvršava naredbe AI Editora (src/agent/executor.ts)
```

Plan izvršava isti kod kao AI Editor u aplikaciji (`executePlan`): snapshot sidecara prije pokretanja,
zaustavljanje na prvoj grešci, preusmjeravanje na novu datoteku nakon HDR-a/panorame/stacka. Ako je otvoreno više
tabova, plan izvršava zadnji aktivni. Za `rapidraw_preview` backend prima novi neobavezni parametar `maxEdge`
(`generate_preview_for_path`), pa AI dobiva sliku od nekoliko stotina KB umjesto punog rendera.
