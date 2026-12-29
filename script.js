
const videoInput = document.getElementById("videoInput");
const dropzone = document.getElementById("dropzone");
const sourceVideo = document.getElementById("sourceVideo");
const fileInfo = document.getElementById("fileInfo");
const generateBtn = document.getElementById("generateBtn");
const progressArea = document.getElementById("progressArea");
const progressText = document.getElementById("progressText");
const progressPercent = document.getElementById("progressPercent");
const progressBar = document.getElementById("progressBar");
const progressDetail = document.getElementById("progressDetail");
const resultsSection = document.getElementById("resultsSection");
const results = document.getElementById("results");
const resultsSummary = document.getElementById("resultsSummary");
const notice = document.getElementById("notice");

let selectedFile = null;
let videoDuration = 0;
let videoUrl = null;
let ffmpeg = null;
let fetchFile = null;
let toBlobURL = null;
let ffmpegReady = false;
let ffmpegQueue = Promise.resolve();
let videoWidth = 0;
let videoHeight = 0;
let enginePromise = null;         // carga del motor (una sola vez)
let outputToken = 0;              // cambia al generar de nuevo o al subir otro vídeo
const outputCache = new Map();    // "clip-formato" -> URL del MP4 ya convertido
let previewStop = null;

// Altura máxima de los clips en modo "Original". Bájala (p. ej. 540) para ir más rápido.
const MAX_HEIGHT = 720;
const FPS = 45;

// Todas las operaciones de FFmpeg pasan por una cola: así nunca se mezclan
// la generación de clips y las conversiones de formato al descargar.
function enqueue(fn){
  const run = ffmpegQueue.then(fn);
  ffmpegQueue = run.catch(() => {});
  return run;
}

const FORMATS = {
  "original": {label:"Original"},
  "9x16": {w:720, h:1280, label:"TikTok 9:16"}
};

function getDownloadFormat(){
  const checked = document.querySelector('input[name="downloadFormat"]:checked');
  return checked && FORMATS[checked.value] ? checked.value : "9x16";
}

// El vídeo de reacción (franja arriba del clip) solo tiene sentido cuando se
// recodifica (formatos 9:16 / 16:9). En "Original" se usa copia directa
// (-c copy) y no hay manera de dibujar nada encima sin perder esa velocidad.
let reactionFile = null;          // File del vídeo de reacción
let reactionDuration = 0;         // duración del vídeo de reacción, en segundos
let reactionVideoUrl = null;      // URL de objeto para sondear su duración

function hasReactionVideo(){
  return !!reactionFile;
}

function updateReactionAvailability(){
  const box = document.getElementById("reactionUpload");
  const input = document.getElementById("reactionVideoInput");
  if(!box) return;
  const disabled = getDownloadFormat() === "original";
  box.classList.toggle("disabled", disabled);
  if(input) input.disabled = disabled;
}

document.querySelectorAll('input[name="downloadFormat"]').forEach(el => {
  el.addEventListener("change", updateReactionAvailability);
});
updateReactionAvailability();

function updateReactionFileInfo(){
  const info = document.getElementById("reactionFileInfo");
  const removeBtn = document.getElementById("removeReactionBtn");
  const dzText = document.getElementById("reactionDropzoneText");
  if(!info || !removeBtn || !dzText) return;
  if(!reactionFile){
    info.classList.add("hidden");
    removeBtn.classList.add("hidden");
    dzText.textContent = "Selecciona un vídeo o arrástralo aquí";
    return;
  }
  const durationText = reactionDuration ? formatTime(reactionDuration) : "leyendo duración…";
  info.innerHTML = `<b>${escapeHtml(reactionFile.name)}</b><span>${formatSize(reactionFile.size)} · ${durationText}</span>`;
  info.classList.remove("hidden");
  removeBtn.classList.remove("hidden");
  dzText.textContent = "Cambiar vídeo de reacción";
}

function setReactionFile(file){
  if(!file) return;
  const looksVideo = file.type.startsWith("video/") || /\.(mp4|mov|webm|mkv|mpeg|mpg)$/i.test(file.name);
  if(!looksVideo){
    showNotice("Ese archivo no parece ser un vídeo compatible para la reacción.","error");
    return;
  }

  clearOutputs(); // los clips ya generados dejan de valer: cambia lo que se superpone

  reactionFile = file;
  reactionDuration = 0;
  if(reactionVideoUrl) URL.revokeObjectURL(reactionVideoUrl);
  reactionVideoUrl = URL.createObjectURL(file);

  const probe = document.getElementById("reactionProbe");
  probe.onloadedmetadata = () => {
    const d = Number(probe.duration);
    reactionDuration = Number.isFinite(d) && d > 0 ? d : 0;
    updateReactionFileInfo();
  };
  probe.src = reactionVideoUrl;
  probe.load();

  updateReactionFileInfo();
}

function clearReactionFile(){
  clearOutputs();
  reactionFile = null;
  reactionDuration = 0;
  if(reactionVideoUrl){ URL.revokeObjectURL(reactionVideoUrl); reactionVideoUrl = null; }
  const input = document.getElementById("reactionVideoInput");
  if(input) input.value = "";
  updateReactionFileInfo();
}

// Punto de entrada del vídeo de reacción para un clip concreto: si la
// reacción es lo bastante larga se sincroniza con el mismo instante que el
// clip (se grabó viendo el vídeo entero); si no llega, se recorta desde
// donde mejor quepa para que al menos se vea toda su duración.
function reactionSeekFor(segment, duration){
  if(!reactionDuration) return 0;
  if(segment.start + duration <= reactionDuration) return segment.start;
  return Math.max(0, reactionDuration - duration);
}

const reactionVideoInput = document.getElementById("reactionVideoInput");
const reactionDropzone = document.getElementById("reactionDropzone");
reactionVideoInput.addEventListener("change", e => setReactionFile(e.target.files[0]));
reactionDropzone.addEventListener("dragover", e => {e.preventDefault();reactionDropzone.classList.add("dragover")});
reactionDropzone.addEventListener("dragleave", () => reactionDropzone.classList.remove("dragover"));
reactionDropzone.addEventListener("drop", e => {
  e.preventDefault();reactionDropzone.classList.remove("dragover");
  setReactionFile(e.dataTransfer.files[0]);
});
document.getElementById("removeReactionBtn").addEventListener("click", clearReactionFile);

function formatTime(seconds){
  seconds = Math.max(0, Number(seconds) || 0);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return h ? `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}` : `${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
}
function formatSize(bytes){
  if(bytes < 1024*1024) return `${(bytes/1024).toFixed(0)} KB`;
  return `${(bytes/1024/1024).toFixed(1)} MB`;
}
function showNotice(message,type=""){
  notice.textContent = message;
  notice.className = `notice ${type}`;
  notice.classList.remove("hidden");
}
function setProgress(percent,text,detail=""){
  progressArea.classList.remove("hidden");
  progressBar.style.width = `${Math.max(0,Math.min(100,percent))}%`;
  progressPercent.textContent = `${Math.round(percent)}%`;
  progressText.textContent = text;
  progressDetail.textContent = detail;
}
function clearNotice(){notice.className="notice hidden";notice.textContent=""}

function setVideoFile(file){
  clearNotice();
  if(!file) return;

  const allowed = ["video/mp4","video/quicktime","video/webm","video/x-matroska","video/mpeg"];
  const looksVideo = file.type.startsWith("video/") || /\.(mp4|mov|webm|mkv|mpeg|mpg)$/i.test(file.name);
  if(!looksVideo || (!allowed.includes(file.type) && !/\.(mp4|mov|webm|mkv|mpeg|mpg)$/i.test(file.name))){
    showNotice("Ese archivo no parece ser un vídeo compatible. Prueba con un MP4 (H.264) si es posible.","error");
    return;
  }

  selectedFile = file;
  videoDuration = 0;
  videoWidth = 0;
  videoHeight = 0;
  clearOutputs();
  generateBtn.disabled = true;
  resultsSection.classList.add("hidden");
  results.innerHTML = "";

  if(videoUrl) URL.revokeObjectURL(videoUrl);
  videoUrl = URL.createObjectURL(file);
  sourceVideo.onloadedmetadata = () => {
    const duration = Number(sourceVideo.duration);
    if (Number.isFinite(duration) && duration > 0) {
      videoDuration = duration;
      ensureEngine().catch(() => {}); // adelanta la carga del motor mientras preparas los clips
      videoWidth = sourceVideo.videoWidth;
      videoHeight = sourceVideo.videoHeight;
      fileInfo.innerHTML = `<b>${escapeHtml(file.name)}</b><span>${formatSize(file.size)} · ${formatTime(videoDuration)}</span>`;
      generateBtn.disabled = false;
    } else {
      showNotice("No se ha podido leer la duración del vídeo. Prueba con otro MP4.","error");
      generateBtn.disabled = true;
    }
  };

  sourceVideo.oncanplay = () => {
    const duration = Number(sourceVideo.duration);
    if (!videoDuration && Number.isFinite(duration) && duration > 0) {
      videoDuration = duration;
      ensureEngine().catch(() => {}); // adelanta la carga del motor mientras preparas los clips
      videoWidth = sourceVideo.videoWidth;
      videoHeight = sourceVideo.videoHeight;
      fileInfo.innerHTML = `<b>${escapeHtml(file.name)}</b><span>${formatSize(file.size)} · ${formatTime(videoDuration)}</span>`;
      generateBtn.disabled = false;
    }
  };

  sourceVideo.src = videoUrl;
  sourceVideo.load();
  sourceVideo.classList.remove("hidden");

  fileInfo.innerHTML = `<b>${escapeHtml(file.name)}</b><span>${formatSize(file.size)} · leyendo duración…</span>`;
  fileInfo.classList.remove("hidden");
  sourceVideo.onerror = () => {
    showNotice("El navegador no puede reproducir este archivo. Para evitar el problema de MP4, utiliza un MP4 H.264/AAC.","error");
    generateBtn.disabled = true;
  };
}

videoInput.addEventListener("change", e => setVideoFile(e.target.files[0]));
dropzone.addEventListener("dragover", e => {e.preventDefault();dropzone.classList.add("dragover")});
dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
dropzone.addEventListener("drop", e => {
  e.preventDefault();dropzone.classList.remove("dragover");
  setVideoFile(e.dataTransfer.files[0]);
});

function escapeHtml(s){
  return String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"}[c]));
}

/*
  Este selector crea varios fragmentos repartidos por el vídeo.
  No pretende decidir semánticamente cuál es "el mejor momento":
  esa detección inteligente requeriría un modelo de IA/backend.

  Duraciones disponibles (segundos): 15, 20, 25, 30, 35, 40 y 60. Se cambian en el HTML (value de cada opción).
*/
const DEFAULT_CLIP_LENGTH = 25;

function getSelectedLength(){
  const checked = document.querySelector('input[name="clipLength"]:checked');
  const value = checked ? Number(checked.value) : DEFAULT_CLIP_LENGTH;
  return Number.isFinite(value) && value >= 3 ? value : DEFAULT_CLIP_LENGTH;
}

function buildSegments(duration, target = DEFAULT_CLIP_LENGTH){
  // Si el vídeo es más corto que la duración pedida, se usa el vídeo entero.
  const length = Math.min(target, duration);

  // Se generan hasta 20 clips, repartidos a lo largo de todo el vídeo.
  // Si el vídeo es demasiado corto, se reduce la cantidad para evitar
  // repetir prácticamente el mismo fragmento.
  const desired = 20;
  let count = desired;
  if(duration < length * 1.5) count = 1;

  const usable = Math.max(0, duration - length);
  const segments = [];
  for(let i=0;i<count;i++){
    const ratio = count === 1 ? .5 : i/(count-1);
    const start = usable * ratio;
    const end = Math.min(duration, start + length);
    if(end-start >= 3) segments.push({start,end});
  }
  return segments;
}


function getInputExtension(file){
  const name = (file?.name || "").toLowerCase();
  const match = name.match(/\.(mp4|mov|webm|mkv|mpeg|mpg|m4v)$/);
  if(match) return match[1];
  if(file?.type === "video/webm") return "webm";
  if(file?.type === "video/quicktime") return "mov";
  return "mp4";
}

function addFfmpegLog(message){
  const log = document.getElementById("ffmpegLog");
  if(!log) return;
  log.classList.remove("hidden");
  log.textContent = (log.textContent + message + "\n").slice(-6000);
}

/* ---------- Motor FFmpeg ---------- */

// Cada motor FFmpeg.wasm usa un solo núcleo del procesador. Para ir más rápido
// se cargan varios y cada uno convierte un trozo del mismo clip a la vez.
function engineCount(){
  const cores = navigator.hardwareConcurrency || 2;
  const memory = navigator.deviceMemory || 4;
  if(memory < 4 || cores < 2) return 1;
  if(/Android|iPhone|iPad|Mobi/i.test(navigator.userAgent)) return 2;
  return cores >= 8 ? 4 : cores >= 4 ? 3 : 2;
}

let maxEngines = engineCount();
let coreURLs = null;              // núcleo descargado una sola vez para todos los motores
const helpers = [];               // motores extra (promesas)

async function createEngine(){
  const ffmpegModule = await import("https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/dist/esm/index.js");
  const engine = new ffmpegModule.FFmpeg();
  engine.mounted = {};

  engine.on("log", ({message}) => {
    console.log("[ClipFinder FFmpeg]", message);
    if(/error|invalid|failed|unable|unknown|no such|not supported/i.test(message)) addFfmpegLog(message);
  });

  // "time" son los microsegundos ya codificados del trozo actual.
  engine.on("progress", ({time}) => {
    if(engine.onTime && Number.isFinite(time) && time > 0) engine.onTime(time / 1e6);
  });

  // Si falla la carga, mostramos un error en vez de quedarnos en el 3 %.
  let timer;
  try{
    await Promise.race([
      engine.load({
        // El worker principal debe ser del mismo origen (GitHub Pages).
        classWorkerURL: new URL("./ffmpeg-worker.js", document.baseURI).href,
        ...coreURLs
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timeout cargando FFmpeg (90 s). Revisa la consola (F12).")), 90000);
      })
    ]);
  }catch(err){
    engine.terminate();
    throw err;
  }finally{
    clearTimeout(timer);
  }
  return engine;
}

async function loadFFmpeg(){
  if(ffmpegReady) return;
  setProgress(3,"Preparando el motor de vídeo…","Descargando el motor MP4. Solo ocurre la primera vez.");

  if(!coreURLs){
    const utilModule = await import("https://cdn.jsdelivr.net/npm/@ffmpeg/util@0.12.2/dist/esm/index.js");
    fetchFile = utilModule.fetchFile;
    toBlobURL = utilModule.toBlobURL;
    const baseURL = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm";
    coreURLs = {
      coreURL: await toBlobURL(`${baseURL}/ffmpeg-core.js`, "text/javascript"),
      wasmURL: await toBlobURL(`${baseURL}/ffmpeg-core.wasm`, "application/wasm")
    };
  }

  ffmpeg = await createEngine();
  ffmpegReady = true;
}

function ensureEngine(){
  if(!enginePromise){
    enginePromise = loadFFmpeg().catch(err => {
      enginePromise = null;
      ffmpeg = null;
      throw err;
    });
  }
  return enginePromise;
}

// Devuelve el motor principal más los extra que se hayan podido cargar.
async function getEngines(){
  await ensureEngine();
  while(helpers.length < maxEngines - 1) helpers.push(createEngine().catch(() => null));
  const extra = (await Promise.all(helpers)).filter(Boolean);
  return [ffmpeg, ...extra];
}

function dropHelpers(){
  maxEngines = 1;
  helpers.splice(0).forEach(p => p.then(e => e && e.terminate()));
}

// Monta el archivo en el motor sin copiarlo a memoria (mucho más rápido).
async function mountFile(engine, dir, file){
  const path = `/${dir}/video.${getInputExtension(file)}`;
  if(engine.mounted[dir] === file) return path;
  if(engine.mounted[dir]) await engine.unmount(`/${dir}`);
  else await engine.createDir(`/${dir}`);
  engine.mounted[dir] = null;
  await engine.mount("WORKERFS", {blobs:[{name:path.split("/").pop(), data:file}]}, `/${dir}`);
  engine.mounted[dir] = file;
  return path;
}

function clearOutputs(){
  outputToken++;
  for(const url of outputCache.values()) URL.revokeObjectURL(url);
  outputCache.clear();
  if(previewStop){
    sourceVideo.removeEventListener("timeupdate", previewStop);
    previewStop = null;
  }
}

// Deja los motores listos en segundo plano mientras miras los clips.
function warmUp(){
  enqueue(getEngines).then(() => {
    setProgress(100,"Motor listo","Elige el formato y pulsa Descargar en el clip que quieras.");
  }).catch(error => {
    console.error(error);
    showNotice("No se ha podido preparar el conversor MP4. Detalle: " + (error?.message || error) + " · Se reintentará al pulsar Descargar.","error");
    setProgress(0,"Error al preparar el motor","El detalle técnico aparece debajo si FFmpeg ha devuelto información.");
  });
}

/* ---------- Exportación de un clip ---------- */

// Si se indica "frames", genera solo un trozo de imagen (sin audio).
function buildExportArgs(fmt, start, duration, input, output, reactionFile, reactionSeek, frames){
  // ORIGINAL: copia directa, sin recodificar. Es la ruta mas rapida.
  // (No admite reacción: al copiar el stream tal cual no hay forma de dibujar nada encima.)
  if(fmt === "original"){
    return [
      "-ss", String(start),
      "-i", input,
      "-t", String(duration),
      "-map", "0:v:0",
      "-map", "0:a?",
      "-c", "copy",
      "-avoid_negative_ts", "make_zero",
      "-movflags", "+faststart",
      "-y", output
    ];
  }

  // Los formatos vertical/horizontal necesitan recodificacion.
  const {w:W,h:H} = FORMATS[fmt];
  const srcAspect = videoWidth && videoHeight ? videoWidth/videoHeight : 16/9;
  const hasReaction = !!reactionFile;
  // Si hay vídeo de reacción, el resultado del fondo (con o sin desenfoque)
  // se deja en [base] en vez de en [v]; la franja de reacción se superpone
  // después encima de [base], así el desenfoque de fondo no se pierde,
  // simplemente queda debajo de la franja de arriba.
  const finalLabel = hasReaction ? "[base]" : ",format=yuv420p[v]";

  let filter;
  if(Math.abs(srcAspect/(W/H) - 1) < 0.02){
    filter = `[0:v]setpts=PTS-STARTPTS,fps=${FPS},scale=${W}:${H},setsar=1${finalLabel}`;
  }else{
    const bw=Math.round(W/8), bh=Math.round(H/8);
    filter =
      `[0:v]setpts=PTS-STARTPTS,fps=${FPS},split=2[bgsrc][fgsrc];` +
      `[bgsrc]scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},boxblur=3:2,scale=${W}:${H},setsar=1[bg];` +
      `[fgsrc]scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[fg];` +
      `[bg][fg]overlay=(W-w)/2:(H-h)/2${finalLabel}`;
  }

  const args = ["-ss", String(start), "-i", input];
  if(hasReaction){
    // Segunda entrada: el vídeo de reacción, ya buscado (-ss) a su propio instante.
    args.push("-ss", String(reactionSeek), "-i", reactionFile);
    // Franja a todo lo ancho arriba, recortada (no deformada) para llenarla.
    const stripH = Math.round(H * 0.34);
    filter +=
      `;[1:v]scale=${W}:${stripH}:force_original_aspect_ratio=increase,crop=${W}:${stripH},setsar=1[rx];` +
      `[base][rx]overlay=0:0,format=yuv420p[v]`;
  }

  args.push(
    ...(frames ? ["-frames:v", String(frames)] : ["-t", String(duration)]),
    "-filter_complex", filter, "-map", "[v]",
    ...(frames ? ["-an"] : ["-map", "0:a?", "-c:a", "aac", "-b:a", "128k"]),
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18",
    "-pix_fmt", "yuv420p", "-fps_mode", "cfr", "-threads", "0",
    "-movflags", "+faststart", "-y", output
  );
  return args;
}
function cancelledError(){
  const e = new Error("cancelado");
  e.cancelled = true;
  return e;
}

async function run(engine, args){
  const code = await engine.exec(args);
  if(code !== 0) throw new Error(`FFmpeg terminó con código ${code}. Mira el registro de abajo.`);
}

// Conversión de una sola vez, con un solo motor.
async function renderSingle(engine, job){
  const {fmt, start, duration, output, reaction, reactionSeek, onProgress} = job;
  const input = await mountFile(engine, "in", job.file);
  const reactionPath = reaction ? await mountFile(engine, "rx", reaction) : null;
  engine.onTime = t => onProgress(Math.min(1, t / duration));
  try{
    await run(engine, buildExportArgs(fmt, start, duration, input, output, reactionPath, reactionSeek));
  }finally{
    engine.onTime = null;
  }
  const data = await engine.readFile(output);
  await engine.deleteFile(output);
  return data;
}

// Reparte la imagen entre varios motores, saca el audio aparte y lo une
// todo sin volver a codificar.
async function renderParallel(engines, job){
  const {fmt, start, duration, output, reaction, reactionSeek, onProgress} = job;
  const n = engines.length;
  const totalFrames = Math.round(duration * FPS);
  const done = new Array(n).fill(0);

  const results = await Promise.allSettled(engines.map(async (engine, i) => {
    const first = Math.floor(totalFrames * i / n);
    const frames = Math.floor(totalFrames * (i + 1) / n) - first;
    const offset = first / FPS;
    const input = await mountFile(engine, "in", job.file);
    const reactionPath = reaction ? await mountFile(engine, "rx", reaction) : null;
    const args = buildExportArgs(fmt, start + offset, duration, input, "part.mp4", reactionPath, reactionSeek + offset, frames);
    engine.onTime = t => {
      done[i] = Math.min(t, frames / FPS);
      onProgress(Math.min(0.97, done.reduce((a,b) => a + b, 0) / duration));
    };
    try{
      await run(engine, args);
    }finally{
      engine.onTime = null;
    }
    const data = await engine.readFile("part.mp4");
    await engine.deleteFile("part.mp4");
    return data;
  }));
  const failed = results.find(r => r.status === "rejected");
  if(failed) throw failed.reason;

  const main = engines[0];
  for(let i=0;i<n;i++) await main.writeFile(`part${i}.mp4`, results[i].value);
  await main.writeFile("parts.txt", results.map((_,i) => `file 'part${i}.mp4'\n`).join(""));

  // Si el vídeo no tiene audio, este paso falla y el clip sale sin sonido.
  const hasAudio = await main.exec(["-ss", String(start), "-t", String(duration), "-i", await mountFile(main, "in", job.file),
    "-vn", "-map", "0:a:0", "-c:a", "aac", "-b:a", "128k", "-y", "audio.m4a"]) === 0;

  await run(main, ["-f", "concat", "-safe", "0", "-i", "parts.txt",
    ...(hasAudio ? ["-i", "audio.m4a", "-map", "0:v", "-map", "1:a"] : ["-map", "0:v"]),
    "-c", "copy", "-movflags", "+faststart", "-y", output]);

  const data = await main.readFile(output);
  const temp = [output, "parts.txt", ...results.map((_,i) => `part${i}.mp4`), ...(hasAudio ? ["audio.m4a"] : [])];
  for(const name of temp) await main.deleteFile(name);
  return data;
}

// Convierte UN clip, directamente desde el vídeo original (una sola codificación).
function renderClip(index, segment, fmt, onProgress){
  const useReaction = fmt !== "original" && hasReactionVideo();
  const key = `${index}-${fmt}-${useReaction ? "vid" : "none"}`;
  if(outputCache.has(key)) return Promise.resolve(outputCache.get(key));

  const token = outputToken;
  return enqueue(async () => {
    if(token !== outputToken) throw cancelledError();
    if(outputCache.has(key)) return outputCache.get(key);

    const duration = Math.max(1, segment.end - segment.start);
    const reaction = useReaction ? reactionFile : null;
    const reactionSeek = reaction ? reactionSeekFor(segment, duration) : 0;
    const job = {fmt, start:segment.start, duration, file:selectedFile, output:`out_${index}_${fmt}.mp4`, reaction, reactionSeek, onProgress};

    onProgress(0);
    const engines = await getEngines();
    // Una reacción más corta que el clip no se puede repartir en trozos.
    const canSplit = fmt !== "original" && engines.length > 1 &&
      (!reaction || reactionSeek + duration <= reactionDuration);

    let data;
    if(canSplit){
      try{
        data = await renderParallel(engines, job);
      }catch(error){
        console.warn("La conversión en paralelo ha fallado; se usa un solo motor.", error);
        dropHelpers(); // normalmente es falta de memoria
        data = await renderSingle(ffmpeg, job);
      }
    }else{
      data = await renderSingle(ffmpeg, job);
    }

    const url = URL.createObjectURL(new Blob([data], {type:"video/mp4"}));
    if(token !== outputToken){ URL.revokeObjectURL(url); throw cancelledError(); }
    outputCache.set(key, url);
    return url;
  });
}

function triggerDownload(url, filename){
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/* ---------- Interfaz ---------- */

function generateClips(){
  if(!selectedFile || !videoDuration) return;

  clearNotice();
  clearOutputs();
  results.innerHTML = "";

  const log = document.getElementById("ffmpegLog");
  if(log){ log.textContent=""; log.classList.add("hidden"); }

  const segments = buildSegments(videoDuration, getSelectedLength());
  if(!segments.length){
    showNotice("No se pudieron crear fragmentos.","error");
    resultsSection.classList.add("hidden");
    return;
  }

  // Los clips son solo tramos del vídeo: aparecen al instante.
  // El MP4 se crea al pulsar "Descargar", ya en el formato elegido.
  segments.forEach((seg,i) => addClipCard(i+1, seg));
  resultsSection.classList.remove("hidden");
  resultsSummary.textContent = `${segments.length} clips listos. Elige el formato y pulsa Descargar.`;
  showNotice("Listo. Previsualiza los clips y descarga los que quieras; el MP4 se genera al descargar.","ok");
  resultsSection.scrollIntoView({behavior:"smooth", block:"start"});

  warmUp();
}

function previewSegment(segment){
  sourceVideo.classList.remove("hidden");
  if(previewStop) sourceVideo.removeEventListener("timeupdate", previewStop);

  previewStop = () => {
    if(sourceVideo.currentTime >= segment.end){
      sourceVideo.pause();
      sourceVideo.removeEventListener("timeupdate", previewStop);
      previewStop = null;
    }
  };
  sourceVideo.addEventListener("timeupdate", previewStop);

  sourceVideo.currentTime = segment.start;
  sourceVideo.play().catch(()=>{});
  sourceVideo.scrollIntoView({behavior:"smooth", block:"center"});
}

function addClipCard(index,segment){
  const nn = String(index).padStart(2,"0");
  const seconds = Math.round(segment.end - segment.start);
  const card = document.createElement("article");
  card.className = "clip-card";
  card.innerHTML = `
    <div class="clip-number">CLIP ${nn}</div>
    <h3>Fragmento ${index}</h3>
    <div class="clip-meta">${formatTime(segment.start)} — ${formatTime(segment.end)} · ${seconds} s · MP4</div>
    <div class="clip-actions">
      <button class="button button-secondary preview">Previsualizar</button>
      <button class="button button-primary download">Descargar MP4</button>
    </div>
  `;

  card.querySelector(".preview").addEventListener("click", () => previewSegment(segment));

  const dl = card.querySelector(".download");
  const label = dl.textContent;

  dl.addEventListener("click", async () => {
    if(dl.classList.contains("is-busy")) return;

    const fmt = getDownloadFormat();
    const fmtLabel = fmt === "original" ? "Original · rápido" : FORMATS[fmt].label;
    const cacheKey = `${index}-${fmt}-${fmt !== "original" && hasReactionVideo() ? "vid" : "none"}`;
    dl.classList.add("is-busy");
    dl.textContent = outputCache.has(cacheKey) ? "Descargando…" : "En cola…";

    try{
      const url = await renderClip(index, segment, fmt, p => {
        dl.textContent = `Convirtiendo ${fmtLabel}… ${Math.round(p*100)}%`;
        setProgress(p*100, `Generando clip ${index} (${fmtLabel})…`, `${formatTime(segment.start)} → ${formatTime(segment.end)}`);
      });
      triggerDownload(url, fmt === "original" ? `clip-${nn}.mp4` : `clip-${nn}-${fmt}.mp4`);
      setProgress(100, "Clip listo", `Clip ${nn} (${fmtLabel}) descargado.`);
    }catch(error){
      if(error && error.cancelled) return;
      console.error(error);
      showNotice("No se ha podido generar el clip." + (error?.message ? ` Detalle: ${error.message}` : ""),"error");
      setProgress(0,"Error al generar el MP4","El detalle técnico aparece debajo si FFmpeg ha devuelto información.");
    }finally{
      dl.classList.remove("is-busy");
      dl.textContent = label;
    }
  });

  results.appendChild(card);
}

generateBtn.addEventListener("click", generateClips);
