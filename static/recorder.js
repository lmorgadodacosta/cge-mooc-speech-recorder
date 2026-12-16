"use strict";
const $ = (id) => document.getElementById(id);
const base = new URL(".", window.location.href);
const storageKey = "speech-exercise:" + base.pathname;
let credentials, exercise, current = 0, busy = false, recorder = null, pending = null;
function message(text, error = false) {
  $("status").textContent = text;
  $("status").classList.toggle("error", error);
}
async function api(path, options = {}) {
  const response = await fetch(new URL(path, base), {
    ...options, headers: { ...(credentials ? {"X-Edit-Token": credentials.edit_token} : {}), ...options.headers }
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "The request failed. Please try again.");
  return data;
}
function render(reloadPlayback = false) {
  $("recordingControls").hidden = exercise.published;
  if (exercise.published) $("playback").pause();
  const recording = busy && Boolean(recorder && recorder.state === "recording");
  $("recordingIndicator").hidden = !recording;
  const wordCount = exercise.words.length;
  const count = exercise.words.filter((_, i) => exercise.recordings[i]).length;
  $("progress").textContent = count + " of " + wordCount + " words saved";
  $("progressBar").max = wordCount;
  $("progressBar").value = count;
  const passageSaved = Boolean(exercise.recordings[wordCount]);
  $("passageProgress").textContent = (passageSaved ? "1" : "0") + " of 1 passage saved";
  $("passageProgressBar").value = passageSaved ? 1 : 0;
  $("word").textContent = current === exercise.words.length ? "Reading passage" : exercise.words[current];
  $("wordSelect").value = current;
  for (const option of $("wordSelect").options) {
    const i = Number(option.value);
    option.textContent = (i === wordCount ? "Reading passage" : (i + 1) + ". " + exercise.words[i]) + (exercise.recordings[i] ? " ✓" : "");
  }
  $("passage").hidden = current !== exercise.words.length;
  $("saved").textContent = exercise.recordings[current] ? "Recording saved. Listen below." : "No recording saved yet.";
  const audio = $("playback");
  const source = exercise.recordings[current];
  audio.hidden = !source;
  if (source) {
    const url = new URL(source, location.origin);
    if (!exercise.published) url.searchParams.set("token", credentials.edit_token);
    if (audio.src !== url.href || reloadPlayback) {
      audio.src = url.href;
      audio.load();
    }
  } else { audio.removeAttribute("src"); audio.load(); }
  $("wordSelect").disabled = busy;
  $("previous").disabled = busy || current === 0;
  $("next").disabled = busy || current === exercise.words.length;
  $("startRecording").disabled = busy || exercise.published;
  $("startRecording").textContent = exercise.recordings[current] ? "Re-record" : current === exercise.words.length ? "Record" : "Record";
  $("stopRecording").disabled = !recorder || recorder.state !== "recording";
  $("publish").disabled = busy || (count === 0 && !passageSaved) || Boolean(pending) || exercise.published;
  $("newExercise").disabled = busy;
  $("retryUpload").hidden = !pending || Boolean(recorder && recorder.state === "recording");
  $("retryUpload").disabled = busy;
  $("share").hidden = !exercise.published;
  if (exercise.published) {
    $("reviewLink").value = new URL(exercise.review_url, location.origin).href;
    $("openReview").href = $("reviewLink").value;
  }
}
function selectWord(index) {
  $("playback").pause();
  current = index;
  render();
}
async function refresh() {
  exercise = await api("api/sessions/" + credentials.id);
}
async function upload() {
  busy = true; render();
  message("Saving recording…");
  const form = new FormData();
  form.append("file", pending.blob, "recording." + pending.extension);
  form.append("capture_metadata", JSON.stringify(pending.metadata));
  try {
    await api("api/sessions/" + credentials.id + "/recordings/" + pending.index, {method: "POST", body: form});
    pending = null;
    await refresh();
    // The per-word URL stays the same after replacing a clip. Reload buffered audio.
    render(true);
    message("Recording saved. Listen back, re-record, or choose Next.");
  } catch (error) {
    message(error.message + (pending ? " Your clip is kept in this tab; use Retry upload before leaving." : " Reload to check your saved progress."), true);
  } finally { busy = false; render(); }
}
$("startRecording").onclick = async () => {
  if (pending && !confirm("Discard the clip that has not uploaded yet?")) return;
  busy = true; render(); message("Preparing microphone…");
  const index = current;
  try {
    const capture = new window.PCMRecorder({
      workletURL:new URL("static/pcm-worklet.js", base).href,
      maxSeconds:index === exercise.words.length ? 300 : 30,
      onstop:({blob, metadata}) => {
        recorder = null;
        pending = {blob, metadata, index, extension:"wav"};
        upload();
      },
      onerror:error => {
        recorder = null; busy = false;
        message(error.message, true); render();
      }
    });
    recorder = capture;
    await capture.start();
    pending = null;
    $("playback").pause();
    message(index === exercise.words.length ? "Recording passage… Press Stop and save when finished (maximum 5 minutes)." : "Recording “" + exercise.words[index] + "”… Press Stop and save when finished (maximum 30 seconds).");
    render();
  } catch (error) {
    busy = false; recorder = null;
    message("Could not start recording: " + error.message, true); render();
  }
};
$("stopRecording").onclick = () => {
  if (recorder && recorder.state === "recording") {
    recorder.stop(); message("Finishing WAV recording…"); render();
  }
};
$("retryUpload").onclick = upload;
$("previous").onclick = () => selectWord(current - 1);
$("next").onclick = () => selectWord(current + 1);
$("wordSelect").onchange = event => selectWord(Number(event.target.value));
$("publish").onclick = async () => {
  if (pending) { message("Save or re-record your pending clip before sharing.", true); return; }
  const count = exercise.words.filter((_, i) => exercise.recordings[i]).length;
  const passageSaved = Boolean(exercise.recordings[exercise.words.length]);
  if (!confirm("Share " + count + " of " + exercise.words.length + " words and " + (passageSaved ? "the reading passage" : "no passage") + "? Only saved recordings will be reviewed. Sharing locks this exercise, including unrecorded items.")) return;
  busy = true; render();
  try {
    await api("api/sessions/" + credentials.id + "/publish", {method:"POST"});
    await refresh(); message("Your exercise is ready for peer review. Copy the link below.");
  } catch (error) { message(error.message, true); }
  finally { busy = false; render(); }
};
$("copyLink").onclick = async () => {
  try { await navigator.clipboard.writeText($("reviewLink").value); message("Review link copied."); }
  catch { $("reviewLink").select(); message("Select and copy the review link."); }
};
$("newExercise").onclick = async () => {
  if (!confirm("Start a new exercise? This browser will stop resuming the current exercise. Keep its review link if it has been shared.")) return;
  try {
    const next = await api("api/sessions" + location.search, {method:"POST"});
    localStorage.setItem(storageKey, JSON.stringify(next));
    location.reload();
  } catch (error) { message(error.message, true); }
};
window.addEventListener("beforeunload", event => {
  if (busy || pending) { event.preventDefault(); event.returnValue = ""; }
});
(async () => {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved) {
      credentials = JSON.parse(saved);
      await refresh();
    } else {
      credentials = await api("api/sessions" + location.search, {method:"POST"});
      localStorage.setItem(storageKey, JSON.stringify(credentials));
      await refresh();
    }
    exercise.words.concat(["Reading passage"]).forEach((word, i) => {
      const option = document.createElement("option"); option.value = i; option.textContent = word;
      $("wordSelect").append(option);
    });
    current = exercise.words.findIndex((_, i) => !exercise.recordings[i]);
    if (current < 0) current = !exercise.recordings[exercise.words.length] ? exercise.words.length : 0;
    $("exercise").hidden = false;
    render();
    message(exercise.published ? "This exercise has been shared. Open the review link to see feedback." : current === exercise.words.length ? "Ready. Record the reading passage below." : "Ready. Record the word shown below.");
  } catch (error) { message(error.message + " Check your exercise link and browser storage permissions, then reload.", true); }
})();







