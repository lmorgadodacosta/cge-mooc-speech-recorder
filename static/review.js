"use strict";
const sessionId = location.pathname.split("/").filter(Boolean).pop();
const base = new URL("../", location.href);
const status = document.getElementById("status");
async function api(path, options = {}) {
  const response = await fetch(new URL("api/sessions/" + sessionId + path, base), options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Request failed. Please try again.");
  return data;
}
function element(tag, text, parent) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (parent) parent.append(node);
  return node;
}
function showFeedback(container, entries, passage = false) {
  container.replaceChildren();
  const summary = passage
    ? entries.length + " review(s)" + (entries.length ? " · Average ease of understanding: " + (entries.reduce((sum, review) => sum + review.rating, 0) / entries.length).toFixed(1) + " / 7" : "")
    : entries.length + " review(s) · " + entries.filter(review => review.intelligible).length + " rated intelligible";
  element("p", summary, container);
  for (const review of entries) {
    const label = passage ? "Ease of understanding: " + review.rating + " / 7" : review.intelligible ? "Intelligible" : "Not intelligible";
    // The API omits profane text; also respect the flag when rendering.
    const comment = !review.comment_hidden && review.comment ? " — " + review.comment : "";
    const entry = element("div", label + comment, container);
    entry.className = "feedback";
  }
}
function commentField(form, suffix) {
  const label = element("label", "Comment (optional)", form);
  label.htmlFor = "comment-" + suffix;
  const comment = element("textarea", undefined, form);
  comment.id = label.htmlFor; comment.maxLength = 2000; comment.rows = 2;
  return comment;
}
(async () => {
  try {
    let exercise = await api("");
    const count = exercise.words.filter((_, index) => exercise.recordings[index]).length;
    status.textContent = count + " of " + exercise.words.length + " word recordings ready for review. " + (exercise.recordings[exercise.words.length] ? "Reading passage included." : "Reading passage not recorded.");
    const completed = new Set();
    const required = count + (exercise.recordings[exercise.words.length] ? 1 : 0);
    const anotherReview = document.getElementById("anotherReview");
    const reviewAnother = document.getElementById("reviewAnother");
    const anotherStatus = document.getElementById("anotherReviewStatus");
    // The invitation appears once every available recording has feedback saved in this visit.
    reviewAnother.onclick = async () => {
      reviewAnother.disabled = true;
      anotherStatus.textContent = "Finding another submission…";
      try {
        const next = await api("/next-review");
        if (next.review_url) location.assign(new URL(next.review_url, location.origin).href);
        else anotherStatus.textContent = "There are no other shared submissions available yet. Please try again later.";
      } catch (error) { anotherStatus.textContent = error.message; }
      finally { reviewAnother.disabled = false; }
    };
    function reviewed(path) {
      completed.add(path);
      if (required > 0 && completed.size === required && anotherReview.hidden) {
        anotherReview.hidden = false;
        anotherReview.scrollIntoView({behavior:"smooth", block:"nearest"});
        reviewAnother.focus();
      }
    }
    function reviewCard(title, index) {
      const card = element("section", undefined, document.getElementById("recordings"));
      card.className = "review-card";
      element("h2", title, card);
      const audio = element("audio", undefined, card);
      audio.controls = true; audio.preload = "none"; audio.src = exercise.recordings[index];
      return card;
    }
    function attachSubmission(form, controls, result, comments, path, payload, entries, passage = false) {
      form.onsubmit = async event => {
        event.preventDefault();
        controls.forEach(control => { control.disabled = true; });
        result.textContent = "Saving…";
        try {
          await api(path, {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload(event))});
          result.textContent = "Feedback saved. Thank you.";
          reviewed(path);
          // Keep the submitted choice visible and prevent accidental duplicate clicks.
          try { exercise = await api(""); showFeedback(comments, entries(), passage); }
          catch { result.textContent = "Feedback saved. Reload to view updated comments."; }
        } catch (error) {
          result.textContent = error.message;
          controls.forEach(control => { control.disabled = false; });
        }
      };
    }
    exercise.words.forEach((word, index) => {
      if (!exercise.recordings[index]) return;
      const card = reviewCard((index + 1) + ". " + word, index);
      const form = element("form", undefined, card);
      element("p", "Is this word easy to understand? Add an optional comment, then click a rating to save.", form);
      const comment = commentField(form, index);
      const choices = element("div", undefined, form);
      choices.className = "rating-choices";
      choices.setAttribute("role", "group");
      choices.setAttribute("aria-label", "Word intelligibility");
      const buttons = [false, true].map(value => {
        const button = element("button", value ? "Intelligible" : "Not intelligible", choices);
        button.type = "submit"; button.value = String(value);
        button.className = "rating-choice " + (value ? "intelligible" : "unintelligible");
        button.setAttribute("aria-pressed", "false");
        return button;
      });
      const result = element("p", "", form); result.setAttribute("role", "status");
      const comments = element("div", undefined, card);
      const entries = () => exercise.reviews.filter(review => review.word_index === index);
      showFeedback(comments, entries());
      // Require an explicit rating, including when submitting by keyboard.
      form.addEventListener("submit", event => {
        if (!buttons.includes(event.submitter)) event.preventDefault();
      });
      attachSubmission(form, [...buttons, comment], result, comments, "/reviews/" + index, event => {
        if (!buttons.includes(event.submitter)) throw new Error("Click an intelligibility rating to save.");
        buttons.forEach(button => {
          const selected = button === event.submitter;
          button.classList.toggle("selected", selected);
          button.setAttribute("aria-pressed", String(selected));
        });
        return {intelligible:event.submitter.value === "true", comment:comment.value};
      }, entries);
    });
    if (exercise.recordings[exercise.words.length]) {
      const card = reviewCard("Reading passage", exercise.words.length);
      const form = element("form", undefined, card);
      const label = element("label", "How easy is the passage to understand?", form);
      label.htmlFor = "passage-rating";
      const slider = element("input", undefined, form);
      slider.id = label.htmlFor; slider.type = "range";
      slider.min = "1"; slider.max = "7"; slider.step = "1"; slider.value = "4";
      slider.className = "passage-slider";
      const endpoints = element("div", undefined, form);
      endpoints.className = "scale-endpoints";
      element("span", "1 — Difficult to understand", endpoints);
      element("span", "7 — Very easy to understand", endpoints);
      const rating = element("output", "", form);
      rating.htmlFor = slider.id;
      function updateRating() {
        rating.textContent = "Selected rating: " + slider.value + " / 7";
        slider.setAttribute("aria-valuetext", slider.value + " out of 7; 1 is difficult to understand, 7 is very easy to understand");
      }
      slider.oninput = updateRating; updateRating();
      const comment = commentField(form, "passage");
      const submit = element("button", "Save passage feedback", form); submit.type = "submit";
      const result = element("p", "", form); result.setAttribute("role", "status");
      const comments = element("div", undefined, card);
      const entries = () => exercise.passage_reviews || [];
      showFeedback(comments, entries(), true);
      attachSubmission(form, [slider, comment, submit], result, comments, "/passage-reviews",
        () => ({rating:Number(slider.value), comment:comment.value}), entries, true);
    }
  } catch (error) { status.textContent = error.message; status.className = "error"; }
})();



