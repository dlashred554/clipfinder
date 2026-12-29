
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
let currentJob = {kind:"none"};   // trabajo de FFmpeg en curso (para la barra de progreso)
let ffmpegQueue = Promise.resolve();
let videoWidth = 0;
let videoHeight = 0;
let enginePromise = null;         // carga del motor (una sola vez)
let inputPromise = null;          // vídeo original ya escrito en la memoria de FFmpeg
let inputName = null;
let outputToken = 0;              // cambia al generar de nuevo o al subir otro vídeo
const outputCache = new Map();    // "clip-formato" -> URL del MP4 ya convertido
let previewStop = null;

// Altura máxima de los clips en modo "Original". Bájala (p. ej. 540) para ir más rápido.
const MAX_HEIGHT = 720;

// Todas las operaciones de FFmpeg pasan por una cola: así nunca se mezclan
// la generación de clips y las conversiones de formato al descargar.
function enqueue(fn){
  const run = ffmpegQueue.then(fn);
  ffmpegQueue = run.catch(() => {});
  return run;
}

const FORMATS = {
  "original": {label:"Original"},
  "9x16": {w:1080, h:1920, label:"TikTok 9:16"}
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
let reactionInputPromise = null;  // vídeo de reacción ya escrito en la memoria de FFmpeg
let reactionInputName = null;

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

function resetReactionInput(){
  if(ffmpegReady && reactionInputName){
    const old = reactionInputName;
    ffmpeg.deleteFile(old).catch(()=>{});
  }
  reactionInputPromise = null;
  reactionInputName = null;
}

function setReactionFile(file){
  if(!file) return;
  const looksVideo = file.type.startsWith("video/") || /\.(mp4|mov|webm|mkv|mpeg|mpg)$/i.test(file.name);
  if(!looksVideo){
    showNotice("Ese archivo no parece ser un vídeo compatible para la reacción.","error");
    return;
  }

  resetReactionInput();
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
  resetReactionInput();
  clearOutputs();
  reactionFile = null;
  reactionDuration = 0;
  if(reactionVideoUrl){ URL.revokeObjectURL(reactionVideoUrl); reactionVideoUrl = null; }
  const input = document.getElementById("reactionVideoInput");
  if(input) input.value = "";
  updateReactionFileInfo();
}

// Escribe el vídeo de reacción en la memoria de FFmpeg una sola vez
// (se reutiliza entre clips y formatos mientras no cambie el fichero).
function ensureReactionInput(){
  if(!reactionFile) return Promise.resolve(null);
  if(!reactionInputPromise){
    const file = reactionFile;
    reactionInputPromise = (async () => {
      await ensureEngine();
      const name = `reaction_input.${getInputExtension(file)}`;
      await ffmpeg.writeFile(name, await fetchFile(file));
      reactionInputName = name;
      return name;
    })().catch(err => { reactionInputPromise = null; throw err; });
  }
  return reactionInputPromise;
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
  resetInput();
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

async function loadFFmpeg(){
  if(ffmpegReady) return;
  setProgress(3,"Preparando el motor de vídeo…","Descargando el motor MP4. Solo ocurre la primera vez.");

  const ffmpegModule = await import("https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/dist/esm/index.js");
  const utilModule = await import("https://cdn.jsdelivr.net/npm/@ffmpeg/util@0.12.2/dist/esm/index.js");

  ffmpeg = new ffmpegModule.FFmpeg();
  fetchFile = utilModule.fetchFile;
  toBlobURL = utilModule.toBlobURL;

  ffmpeg.on("log", ({message}) => {
    console.log("[ClipFinder FFmpeg]", message);
    if(/error|invalid|failed|unable|unknown|no such|not supported/i.test(message)) addFfmpegLog(message);
  });

  // Progreso real del clip que se está convirtiendo (0..1).
  // "time" son microsegundos ya codificados; se compara con la duración del clip
  // (el "progress" de la librería se calcula sobre el vídeo entero y no sirve aquí).
  ffmpeg.on("progress", ({progress,time}) => {
    if(currentJob.kind !== "export") return;
    let p = Number.isFinite(time) && time > 0 && currentJob.duration
      ? (time / 1e6) / currentJob.duration
      : progress;
    if(!Number.isFinite(p)) return;
    currentJob.onProgress(Math.max(0, Math.min(1, p)));
  });

  const baseURL = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm";
  const localWorkerURL = new URL("./ffmpeg-worker.js", document.baseURI).href;

  const loadPromise = ffmpeg.load({
    // El worker principal debe ser del mismo origen (GitHub Pages).
    classWorkerURL: localWorkerURL,
    coreURL: await toBlobURL(`${baseURL}/ffmpeg-core.js`, "text/javascript"),
    wasmURL: await toBlobURL(`${baseURL}/ffmpeg-core.wasm`, "application/wasm")
  });

  // Si falla la carga, mostramos un error en vez de quedarnos en el 3 %.
  await Promise.race([
    loadPromise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Timeout cargando FFmpeg (90 s). Revisa la consola (F12).")), 90000)
    )
  ]);
  ffmpegReady = true;
}

function ensureEngine(){
  if(!enginePromise){
    enginePromise = loadFFmpeg().catch(err => {
      enginePromise = null;
      try{ ffmpeg && ffmpeg.terminate(); }catch(_){}
      ffmpeg = null;
      reactionInputPromise = null; // el FS del motor anterior ya no existe
      reactionInputName = null;
      throw err;
    });
  }
  return enginePromise;
}

// Copia el vídeo original a la memoria de FFmpeg (una sola vez por vídeo).
function ensureInput(){
  if(!inputPromise){
    const file = selectedFile;
    inputPromise = (async () => {
      await ensureEngine();
      setProgress(6,"Preparando el vídeo…","Cargando el vídeo en el motor. Solo ocurre una vez.");
      const name = `input.${getInputExtension(file)}`;
      await ffmpeg.writeFile(name, await fetchFile(file));
      inputName = name;
      return name;
    })().catch(err => { inputPromise = null; throw err; });
  }
  return inputPromise;
}

function resetInput(){
  if(ffmpegReady && inputName){
    const old = inputName;
    ffmpeg.deleteFile(old).catch(()=>{});
  }
  inputPromise = null;
  inputName = null;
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

// Deja el motor y el vídeo listos en segundo plano mientras miras los clips.
async function warmUp(){
  // No descargar FFmpeg por adelantado si el navegador puede intentar WebCodecs.
  // FFmpeg se carga automáticamente si el intento acelerado no funciona.
  try{
    if(typeof VideoEncoder !== "undefined" &&
       (HTMLMediaElement.prototype.captureStream || HTMLMediaElement.prototype.mozCaptureStream) &&
       typeof VideoEncoder.isConfigSupported === "function"){
      const support = await VideoEncoder.isConfigSupported({
        codec:"avc1.42001f",width:1080,height:1920,bitrate:14000000,
        framerate:45,hardwareAcceleration:"prefer-hardware"
      });
      if(support && support.supported){
        setProgress(100,"Aceleración de vídeo disponible","El navegador intentará usar la GPU. FFmpeg se usará automáticamente si no es compatible.");
        return;
      }
    }
  }catch(error){
    console.info("[ClipFinder] WebCodecs no disponible; se preparará FFmpeg.",error);
  }
  ensureInput().then(() => {
    setProgress(100,"Motor listo","Elige el formato y pulsa Descargar en el clip que quieras.");
  }).catch(error => {
    console.error(error);
    showNotice("No se ha podido preparar el conversor MP4. Detalle: " + (error?.message || error) + " · Se reintentará al pulsar Descargar.","error");
    setProgress(0,"Error al preparar el motor","El detalle técnico aparece debajo si FFmpeg ha devuelto información.");
  });
}

/* ---------- Exportación de un clip ---------- */

function buildExportArgs(fmt, start, duration, input, output, reactionFile, reactionSeek){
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
    filter = `[0:v]fps=45,scale=${W}:${H},setsar=1${finalLabel}`;
  }else{
    const bw=Math.round(W/8), bh=Math.round(H/8);
    filter =
      `[0:v]fps=45,split=2[bgsrc][fgsrc];` +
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
    "-t", String(duration),
    "-filter_complex", filter, "-map", "[v]", "-map", "0:a?",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18",
    "-pix_fmt", "yuv420p", "-threads", "0", "-c:a", "aac", "-b:a", "128k",
    "-movflags", "+faststart", "-y", output
  );
  return args;
}
function cancelledError(){
  const e = new Error("cancelado");
  e.cancelled = true;
  return e;
}

// Ruta acelerada: WebCodecs/Mediabunny intenta codificar H.264 con hardware.
 // Si el navegador no ofrece la API o falla el encoder, renderClip vuelve a FFmpeg.
let mediabunnyPromise = null;

async function renderClipHardware(segment, onProgress){
  if(typeof VideoEncoder === "undefined") throw new Error("WebCodecs no está disponible");
  const capture = HTMLMediaElement.prototype.captureStream || HTMLMediaElement.prototype.mozCaptureStream;
  if(!capture) throw new Error("El navegador no permite capturar audio del vídeo");

  if(!mediabunnyPromise){
    mediabunnyPromise = import("https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/dist/bundles/mediabunny.mjs");
  }
  const mb = await mediabunnyPromise;
  const {Output, Mp4OutputFormat, BufferTarget, CanvasSource, MediaStreamAudioTrackSource, Quality} = mb;

  const makeVideo = async (file, muted) => {
    const el = document.createElement("video");
    el.preload = "auto";
    el.playsInline = true;
    el.muted = muted;
    el.src = URL.createObjectURL(file);
    await new Promise((resolve,reject) => {
      el.onloadedmetadata = resolve;
      el.onerror = () => reject(new Error("No se pudo abrir el vídeo para aceleración"));
    });
    return el;
  };

  let main = null, reaction = null, mainUrl = null, reactionUrl = null;
  let output = null, audioStream = null;
  try{
    main = document.createElement("video");
    main.preload = "auto";
    main.playsInline = true;
    main.muted = true;
    mainUrl = URL.createObjectURL(selectedFile);
    main.src = mainUrl;
    await new Promise((resolve,reject) => {
      main.onloadedmetadata = resolve;
      main.onerror = () => reject(new Error("No se pudo abrir el vídeo principal"));
    });

    if(reactionFile){
      reaction = document.createElement("video");
      reaction.preload = "auto";
      reaction.playsInline = true;
      reaction.muted = true;
      reactionUrl = URL.createObjectURL(reactionFile);
      reaction.src = reactionUrl;
      await new Promise((resolve,reject) => {
        reaction.onloadedmetadata = resolve;
        reaction.onerror = () => reject(new Error("No se pudo abrir el vídeo de reacción"));
      });
    }

    const seek = (el,time) => new Promise((resolve,reject) => {
      if(Math.abs(el.currentTime-time) < 0.02) return resolve();
      el.onseeked = resolve;
      el.onerror = () => reject(new Error("No se pudo posicionar el vídeo"));
      el.currentTime = Math.max(0,time);
    });

    await seek(main, segment.start);
    if(reaction){
      await seek(reaction, reactionSeekFor(segment, segment.end-segment.start));
    }

    const W = 1080, H = 1920, fps = 45;
    const canvas = document.createElement("canvas");
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext("2d", {alpha:false});
    if(!ctx) throw new Error("Canvas no disponible");

    const outputTarget = new BufferTarget();
    output = new Output({format:new Mp4OutputFormat({fastStart:"in-memory"}), target:outputTarget});
    const canvasSource = new CanvasSource(canvas, {
      codec:"avc",
      quality:new Quality({bitrate:14000000}),
      hardwareAcceleration:"prefer-hardware",
      latencyMode:"quality"
    });
    output.addVideoTrack(canvasSource,{frameRate:fps});

    audioStream = capture.call(main);
    const audioTracks = audioStream.getAudioTracks();
    let audioSource = null;
    if(audioTracks.length){
      audioSource = new MediaStreamAudioTrackSource(audioTracks[0], {
        codec:"aac",
        quality:new Quality({bitrate:128000})
      });
      output.addAudioTrack(audioSource);
    }

    await output.start();
    await Promise.all([
      main.play(),
      ...(reaction ? [reaction.play()] : [])
    ]);

    const duration = Math.max(1,segment.end-segment.start);
    const totalFrames = Math.ceil(duration*fps);
    const waitFrame = () => new Promise(resolve => requestAnimationFrame(resolve));

    for(let i=0;i<totalFrames;i++){
      const t = i/fps;
      if(main.ended || main.currentTime >= segment.end) break;

      if(Math.abs((main.currentTime-segment.start)-t) > 0.16 && i > 0){
        await waitFrame();
      }

      const srcW = main.videoWidth || videoWidth || 16;
      const srcH = main.videoHeight || videoHeight || 9;
      const aspect = srcW/srcH;
      ctx.save();
      if(Math.abs(aspect/(W/H)-1) < 0.02){
        ctx.drawImage(main,0,0,W,H);
      }else{
        const scale = Math.max(W/srcW,H/srcH);
        const bw = srcW*scale, bh = srcH*scale;
        ctx.filter = "blur(24px)";
        ctx.drawImage(main,(W-bw)/2,(H-bh)/2,bw,bh);
        ctx.filter = "none";
        const fgScale = Math.min(W/srcW,H/srcH);
        const fw = srcW*fgScale, fh = srcH*fgScale;
        ctx.drawImage(main,(W-fw)/2,(H-fh)/2,fw,fh);
      }

      if(reaction && reaction.readyState >= 2){
        const stripH = Math.round(H*0.34);
        const rw = reaction.videoWidth || 16, rh = reaction.videoHeight || 9;
        const scale = Math.max(W/rw,stripH/rh);
        const cw = rw*scale, ch = rh*scale;
        ctx.drawImage(reaction,(W-cw)/2,(stripH-ch)/2,cw,ch);
      }
      ctx.restore();

      await canvasSource.add(t,1/fps);
      onProgress(Math.min(0.99,(i+1)/totalFrames));
      await waitFrame();
    }

    main.pause();
    if(reaction) reaction.pause();
    canvasSource.close();
    if(audioSource) audioSource.close();
    await output.finalize();
    const buffer = outputTarget.buffer;
    if(!buffer || !buffer.byteLength) throw new Error("La codificación acelerada no generó un MP4");
    onProgress(1);
    return new Blob([buffer],{type:"video/mp4"});
  }catch(error){
    try{ if(output && output.state === "started") await output.cancel(); }catch(_){}
    throw error;
  }finally{
    try{ if(main) main.pause(); }catch(_){}
    try{ if(reaction) reaction.pause(); }catch(_){}
    try{ if(audioStream) audioStream.getTracks().forEach(track=>track.stop()); }catch(_){}
    if(mainUrl) URL.revokeObjectURL(mainUrl);
    if(reactionUrl) URL.revokeObjectURL(reactionUrl);
  }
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
    const reactionSeek = useReaction ? reactionSeekFor(segment, duration) : 0;
    const output = `out_${index}_${fmt}.mp4`;

    currentJob = {kind:"export", duration, onProgress};
    try{
      onProgress(0);
      let resultBlob = null;
      if(fmt === "9x16"){
        try{
          resultBlob = await renderClipHardware(segment,onProgress);
          console.info("[ClipFinder] Exportación WebCodecs completada; se solicitó aceleración por hardware.");
        }catch(hardwareError){
          console.warn("[ClipFinder] Aceleración no disponible; se usa FFmpeg:",hardwareError);
          addFfmpegLog("Aceleración por hardware no disponible: " + (hardwareError?.message || hardwareError) + ". Se continúa con FFmpeg.");
        }
      }
      if(!resultBlob){
        const input = await ensureInput();
        const reactionFilePath = useReaction ? await ensureReactionInput() : null;
        const code = await ffmpeg.exec(buildExportArgs(fmt, segment.start, duration, input, output, reactionFilePath, reactionSeek));
        if(code !== 0) throw new Error(`FFmpeg terminó con código ${code}. Mira el registro de abajo.`);
        const data = await ffmpeg.readFile(output);
        await ffmpeg.deleteFile(output);
        resultBlob = new Blob([data], {type:"video/mp4"});
      }
      const url = URL.createObjectURL(resultBlob);
      if(token !== outputToken){ URL.revokeObjectURL(url); throw cancelledError(); }
      outputCache.set(key, url);
      return url;
    }finally{
      currentJob = {kind:"none"};
    }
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
