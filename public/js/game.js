/* Vacantastic — game client.
 *
 * Reads the room uuid from window.VAC (injected by the Blade template) and the
 * player token from localStorage. Renders the game based on the room state and
 * stays in sync over a Reverb (Pusher-protocol) WebSocket.
 */
(function () {
  'use strict';

  const VAC = window.VAC || {};
  const uuid = VAC.uuid;
  const game = document.getElementById('game');
  const toastEl = document.getElementById('toast');

  const state = {
    uuid,
    token: localStorage.getItem('vacantastic:' + uuid),
    room: null,
    players: [],
    round: null,
  };

  // ---- Map / timer handles (destroyed on each full re-render) ----
  let gameMap = null;
  let targetMap = null;
  let myMarker = null;
  let targetMarker = null;
  let myPin = null;
  let target = null;
  let timerInterval = null;
  let pusher = null;
  let hostChannel = null;
  const hostGuessMarkers = new Map();
  const hostViewCircles = new Map();

  const OSM = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

  // Localized OSM tile servers (labels in the viewer's own language), keyed by
  // language code. Only servers verified to be up are listed; anything else
  // falls back to the standard OSM layer (English labels).
  const LOCALIZED_TILES = {
    de: { url: 'https://tile.openstreetmap.de/{z}/{x}/{y}.png', attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, <a href="https://openstreetmap.de/">OSM.DE</a>' },
    fr: { url: 'https://a.tile.openstreetmap.fr/osmfr/{z}/{x}/{y}.png', attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, <a href="https://www.openstreetmap.fr/">OSM France</a>' },
    ja: { url: 'https://tile.openstreetmap.jp/{z}/{x}/{y}.png', attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, <a href="https://www.openstreetmap.jp/">OSM Japan</a>' },
  };

  // Tile layer for the viewer's language (e.g. German street names for a
  // German browser). Used by every map in the game.
  function mapTiles() {
    const lang = (((navigator.languages && navigator.languages[0]) || navigator.language || 'en').slice(0, 2)).toLowerCase();
    const def = LOCALIZED_TILES[lang] || { url: OSM, attribution: OSM_ATTR };
    return L.tileLayer(def.url, { maxZoom: 19, attribution: def.attribution });
  }

  // ---------- helpers ----------
  function currentPlayer() { return state.players.find((player) => player.you) || null; }
  function isHost() { return !!(currentPlayer() && currentPlayer().isHost); }

  function toast(message) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => toastEl.classList.remove('show'), 2600);
  }

  async function api(method, path, body) {
    const headers = {};
    if (state.token) headers['X-Player-Token'] = state.token;
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const response = await fetch(path, { method, headers, body: payload });
    if (!response.ok) {
      const errorPayload = await response.json().catch(() => ({}));
      throw new Error(errorPayload.message || `Request failed (${response.status})`);
    }
    return response.status === 204 ? null : response.json();
  }

  // The photo URL needs the player's own token. The state endpoint already embeds
  // it; the (shared) broadcast does not, so append it when missing.
  function photoSrc(url) {
    if (!url) return null;
    if (url.includes('token=')) return url;
    return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(state.token);
  }

  // ---------- photo lightbox (zoom) ----------
  // Click the photo to inspect it full-size: wheel/pinch to zoom, drag to pan.
  function openLightbox(url) {
    if (!url || document.querySelector('.lightbox')) return;

    const lightbox = document.createElement('div');
    lightbox.className = 'lightbox';
    lightbox.innerHTML = `
      <div class="lb-bar">
        <button class="lb-btn" data-act="out" title="Zoom out">&minus;</button>
        <button class="lb-btn" data-act="in" title="Zoom in">+</button>
        <button class="lb-btn" data-act="reset" title="Fit to screen">1:1</button>
        <button class="lb-btn" data-act="close" title="Close">&times;</button>
      </div>
      <img src="${url}" alt="Photo">`;
    document.body.appendChild(lightbox);

    const img = lightbox.querySelector('img');
    let scale = 1, translateX = 0, translateY = 0;
    const apply = () => { img.style.transform = `translate(${translateX}px, ${translateY}px) scale(${scale})`; };

    // Zoom while keeping the point (cx, cy) — offset from the overlay center — fixed.
    const zoomAt = (offsetX, offsetY, zoomFactor) => {
      const next = Math.min(8, Math.max(1, scale * zoomFactor));
      const scaleFactor = next / scale;
      translateX = offsetX - (offsetX - translateX) * scaleFactor;
      translateY = offsetY - (offsetY - translateY) * scaleFactor;
      scale = next;
      if (scale === 1) { translateX = 0; translateY = 0; }
      apply();
    };

    const centerOffset = (clientX, clientY) => {
      const bounds = lightbox.getBoundingClientRect();
      return { x: clientX - (bounds.left + bounds.width / 2), y: clientY - (bounds.top + bounds.height / 2) };
    };

    lightbox.addEventListener('wheel', (event) => {
      event.preventDefault();
      const center = centerOffset(event.clientX, event.clientY);
      zoomAt(center.x, center.y, event.deltaY < 0 ? 1.2 : 1 / 1.2);
    }, { passive: false });

    // Drag to pan; two-finger pinch to zoom (touch).
    const pointers = new Map();
    let pinchDist = null;
    let downOnBackground = false;
    lightbox.addEventListener('pointerdown', (event) => {
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      downOnBackground = event.target === lightbox;
      // Capture only for drags on the image. Pointer capture retargets the
      // synthetic click to the overlay, which would otherwise close the lightbox.
      if (!downOnBackground && event.target.tagName === 'IMG') {
        try { lightbox.setPointerCapture(event.pointerId); } catch (error) { /* ignore */ }
      }
    });
    lightbox.addEventListener('pointermove', (event) => {
      const previousPosition = pointers.get(event.pointerId);
      if (!previousPosition) return;
      if (pointers.size === 1) {
        translateX += event.clientX - previousPosition.x;
        translateY += event.clientY - previousPosition.y;
        apply();
      } else if (pointers.size === 2) {
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        const [firstPointer, secondPointer] = [...pointers.values()];
        const pinchDistance = Math.hypot(firstPointer.x - secondPointer.x, firstPointer.y - secondPointer.y);
        if (pinchDist) {
          const center = centerOffset((firstPointer.x + secondPointer.x) / 2, (firstPointer.y + secondPointer.y) / 2);
          zoomAt(center.x, center.y, pinchDistance / pinchDist);
        }
        pinchDist = pinchDistance;
      }
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    });
    const release = (event) => {
      pointers.delete(event.pointerId);
      if (pointers.size < 2) pinchDist = null;
    };
    lightbox.addEventListener('pointerup', release);
    lightbox.addEventListener('pointercancel', release);

    const onKey = (event) => { if (event.key === 'Escape') close(); };
    const close = () => {
      document.removeEventListener('keydown', onKey);
      lightbox.remove();
    };
    document.addEventListener('keydown', onKey);
    lightbox.addEventListener('click', (event) => { if (downOnBackground && event.target === lightbox) close(); });
    lightbox.querySelector('[data-act="close"]').addEventListener('click', close);
    lightbox.querySelector('[data-act="in"]').addEventListener('click', () => zoomAt(0, 0, 1.5));
    lightbox.querySelector('[data-act="out"]').addEventListener('click', () => zoomAt(0, 0, 1 / 1.5));
    lightbox.querySelector('[data-act="reset"]').addEventListener('click', () => { scale = 1; translateX = 0; translateY = 0; apply(); });
  }

  function fmtDist(distance) {
    if (distance == null) return '—';
    if (distance < 1000) return Math.round(distance) + ' m';
    return (distance / 1000).toFixed(distance < 10000 ? 2 : 1) + ' km';
  }

  function cleanup() {
    if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
    if (gameMap) { gameMap.remove(); gameMap = null; }
    if (targetMap) { targetMap.remove(); targetMap = null; }
    myMarker = null; targetMarker = null; myPin = null; target = null;
    hostGuessMarkers.clear();
    hostViewCircles.clear();
  }

  // ---------- state ----------
  async function loadState() {
    try {
      const data = await api('GET', `/api/rooms/${state.uuid}/state`);
      state.room = data.room;
      state.players = data.players;
      state.round = data.round;
      syncHostChannel();
      render();
    } catch (error) {
      if (error.message.includes('401') || /401/.test(error.message)) {
        // Token invalid — force re-join.
        state.token = null;
        localStorage.removeItem('vacantastic:' + state.uuid);
        renderJoin();
      } else {
        toast(error.message);
      }
    }
  }

  function render() {
    cleanup();
    const status = state.round ? state.round.status : null;
    if (!state.round || status === 'setup') renderLobby();
    else if (status === 'playing') renderPlaying();
    else if (status === 'finished') renderFinished();
  }

  // ---------- join ----------
  function renderJoin() {
    game.innerHTML = `
      <div class="center">
        <h2>Join the game</h2>
        <p class="muted">Enter a name to join this room.</p>
        <input type="text" id="join-name" maxlength="32" placeholder="Your name" autocomplete="off">
        <button id="join-btn">Join</button>
        <p class="muted" id="join-err" style="color:var(--danger)"></p>
      </div>`;
    const input = document.getElementById('join-name');
    const joinButton = document.getElementById('join-btn');
    const joinError = document.getElementById('join-err');
    const doJoin = async () => {
      const name = input.value.trim();
      if (!name) { joinError.textContent = 'Please enter a name.'; return; }
      joinButton.disabled = true;
      try {
        const response = await api('POST', `/api/rooms/${state.uuid}/join`, { name });
        state.token = response.token;
        localStorage.setItem('vacantastic:' + state.uuid, state.token);
        connectWS();
        await loadState();
      } catch (error) {
        joinError.textContent = error.message;
        joinButton.disabled = false;
      }
    };
    joinButton.addEventListener('click', doJoin);
    input.addEventListener('keydown', (event) => { if (event.key === 'Enter') doJoin(); });
    input.focus();
  }

  // ---------- players ----------
  function renderPlayers() {
    const playersList = document.getElementById('players');
    if (!playersList) return;
    playersList.innerHTML = state.players.map((player) => `
      <span class="chip ${player.submitted ? 'submitted' : ''}">
        <span class="dot"></span>
        <span class="${player.isHost ? 'host' : ''}">${escapeHtml(player.name)}</span>
        ${player.isHost ? '<span class="host">host</span>' : ''}
        ${player.you ? '<span class="you">you</span>' : ''}
        ${!player.isHost ? `<span class="score">${player.totalScore || 0} pts</span>` : ''}
      </span>`).join('');
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
  }

  // Wires the #photo <img> (present in both the playing and finished views)
  // to the round's photo, with click-to-zoom. No-ops without a photo/element.
  function mountPhoto(photoUrl) {
    const url = photoSrc(photoUrl);
    const img = document.getElementById('photo');
    if (!url || !img) return;
    img.src = url;
    img.onerror = () => { img.alt = 'Photo unavailable'; };
    img.addEventListener('click', () => openLightbox(url));
  }

  // ---------- lobby ----------
  function renderLobby() {
    const hasRound = !!state.round;
    game.innerHTML = `
      <div class="card">
        <h2>${hasRound ? 'Round is ready' : 'Waiting for the host'}</h2>
        <p class="muted">${hasRound ? 'A round is set up and waiting to start.' : 'The host will upload a vacation photo to begin.'}</p>
        <div class="players" id="players"></div>
        <div id="host-controls">${hostControls()}</div>
      </div>`;
    renderPlayers();
    wireHostControls();
  }

  // ---------- playing ----------
  function renderPlaying() {
    const round = state.round;
    const host = isHost();
    game.innerHTML = `
      <div class="grid playing">
        <div>
          <div class="photo-wrap"><img id="photo" alt="Where was this photo taken?"></div>
          <div class="toolbar">
            <div class="timer" id="timer">--:--</div>
            <div class="tally" id="tally"></div>
          </div>
          <div class="toolbar">
            ${host
              ? '<span class="muted">You set the location — player pins and where they are looking appear on the map in real time.</span>'
              : '<button id="submit-btn" disabled>Submit guess</button><span class="muted">Click the map to drop your pin. Click the photo to zoom.</span>'}
            ${host ? '<button id="reveal-btn" class="secondary">Reveal now</button>' : ''}
          </div>
        </div>
        <div class="map" id="map"></div>
      </div>`;

    mountPhoto(round.photoUrl);

    initGameMap(host);
    // The host watches: show where players have dropped their pins and where
    // they are currently looking (a circle around each player's viewport).
    if (host) {
      if (Array.isArray(round.guesses)) {
        for (const guess of round.guesses) {
          hostGuessMarkers.set(guess.id, L.marker([guess.lat, guess.lng]).addTo(gameMap).bindTooltip(escapeHtml(guess.name)));
        }
      }
      if (Array.isArray(round.views)) {
        for (const view of round.views) upsertViewCircle(view);
      }
    }
    startTimer(round.endsAt);
    updateTally();

    if (!host) document.getElementById('submit-btn').addEventListener('click', submitGuess);
    if (host) document.getElementById('reveal-btn').addEventListener('click', reveal);
  }

  function initGameMap(host) {
    if (gameMap) { gameMap.remove(); gameMap = null; }
    myMarker = null;
    myPin = null;
    gameMap = L.map('map');
    mapTiles().addTo(gameMap);

    // Everyone starts at Null Island (0, 0) — the classic GeoGuessr start.
    gameMap.setView([0, 0], 4);

    // The host watches; only guessers place a pin.
    if (host) return;
    const already = state.round && state.round.myGuess;
    if (already) {
      myPin = { lat: already.lat, lng: already.lng };
      myMarker = L.marker([already.lat, already.lng]).addTo(gameMap);
      const submitButton = document.getElementById('submit-btn');
      if (submitButton) { submitButton.disabled = true; submitButton.textContent = 'Submitted ✓'; }
    } else {
      gameMap.on('click', (event) => setMyPin(event.latlng.lat, event.latlng.lng));
    }
    // Let the host see where I am looking (throttled).
    startViewReporting();
  }

  // Leaflet lets the map pan continuously past +/-180° longitude, so a pin
  // placed (or the map center) after scrolling far west/east comes back
  // "unwrapped" — e.g. -220 instead of its Japan-equivalent 140. The marker
  // itself is left as-is (so it stays exactly where the user clicked/dragged,
  // with no visual jump); this only normalizes the value sent to the server,
  // which validates longitude within -180..180.
  function wrapLng(lat, lng) {
    return L.latLng(lat, lng).wrap();
  }

  function setMyPin(lat, lng) {
    myPin = { lat, lng };
    if (myMarker) myMarker.setLatLng([lat, lng]);
    else {
      myMarker = L.marker([lat, lng], { draggable: true }).addTo(gameMap);
      myMarker.on('drag', () => { const point = myMarker.getLatLng(); myPin = { lat: point.lat, lng: point.lng }; });
    }
    const submitButton = document.getElementById('submit-btn');
    if (submitButton) submitButton.disabled = false;
  }

  async function submitGuess() {
    if (!myPin) return;
    const submitButton = document.getElementById('submit-btn');
    submitButton.disabled = true;
    submitButton.textContent = 'Submitting…';
    try {
      const pinWrapped = wrapLng(myPin.lat, myPin.lng);
      await api('POST', `/api/rooms/${state.uuid}/rounds/${state.round.id}/guess`, { lat: pinWrapped.lat, lng: pinWrapped.lng });
      // Lock the map; the reveal will arrive via the round.finished broadcast.
      if (myMarker) myMarker.dragging.disable();
      gameMap.off('click');
      submitButton.textContent = 'Submitted ✓';
    } catch (error) {
      toast(error.message);
      submitButton.disabled = false;
      submitButton.textContent = 'Submit guess';
    }
  }

  // Report where I am looking on the map so the host can follow my search.
  // Throttled to ~1 update/second, with a trailing send for the final position.
  function startViewReporting() {
    if (isHost() || !gameMap) return;
    let lastSent = 0;
    let trailing = null;

    const send = () => {
      if (!state.round || state.round.status !== 'playing') return;
      const center = wrapLng(gameMap.getCenter().lat, gameMap.getCenter().lng);
      api('POST', `/api/rooms/${state.uuid}/rounds/${state.round.id}/view`, {
        lat: center.lat,
        lng: center.lng,
        zoom: gameMap.getZoom(),
        widthPx: gameMap.getSize().x,
      }).catch(() => { /* best effort — the host just misses an update */ });
    };

    gameMap.on('moveend', () => {
      if (Date.now() - lastSent >= 1000) {
        lastSent = Date.now();
        send();
      } else if (!trailing) {
        trailing = setTimeout(() => {
          trailing = null;
          lastSent = Date.now();
          send();
        }, 1000);
      }
    });

    send(); // initial report so the host sees me right away
  }

  function updateTally() {
    const tallyElement = document.getElementById('tally');
    if (!tallyElement || !state.round) return;
    const guessers = state.players.filter((player) => !player.isHost);
    const submitted = guessers.filter((player) => player.submitted).length;
    tallyElement.textContent = `${submitted} of ${guessers.length} guessing`;
  }

  // ---------- finished ----------
  function renderFinished() {
    const round = state.round;
    const hasPhoto = !!round.photoUrl;
    game.innerHTML = `
      <div class="card">
        <h2>Results</h2>
        <p class="muted">The true location is revealed. Closest guess wins.${hasPhoto ? ' Click the photo to zoom in.' : ''}</p>
        <div class="${hasPhoto ? 'grid finished' : ''}" style="margin-bottom:16px">
          ${hasPhoto ? '<div class="photo-wrap"><img id="photo" alt="Where was this photo taken?"></div>' : ''}
          <div class="map" id="map"></div>
        </div>
        <table>
          <thead><tr><th>#</th><th>Player</th><th>Distance</th><th>Score</th><th>Total</th></tr></thead>
          <tbody id="results-body"></tbody>
        </table>
        <p class="muted" style="margin-top:8px">Score is this round; Total adds up across every round played in this room.</p>
        <div id="host-controls" style="margin-top:16px">${hostControls()}</div>
      </div>`;
    mountPhoto(round.photoUrl);
    renderResultsMap();
    renderResultsTable();
    wireHostControls();
  }

  function targetIcon() {
    return L.divIcon({
      className: '',
      html: '<div style="width:22px;height:22px;border-radius:50%;background:#ff8a3d;border:3px solid #fff;box-shadow:0 0 0 3px rgba(255,138,61,.5)"></div>',
      iconSize: [22, 22],
      iconAnchor: [11, 11],
    });
  }

  function renderResultsMap() {
    const round = state.round;
    if (gameMap) { gameMap.remove(); gameMap = null; }
    gameMap = L.map('map');
    mapTiles().addTo(gameMap);

    const points = [];
    if (round.target) {
      L.marker([round.target.lat, round.target.lng], { icon: targetIcon(), zIndexOffset: 1000 })
        .addTo(gameMap).bindTooltip('True location', { permanent: false });
      points.push([round.target.lat, round.target.lng]);
    }
    for (const result of round.results) {
      if (result.lat != null && result.lng != null) {
        L.marker([result.lat, result.lng]).addTo(gameMap)
          .bindTooltip(`${escapeHtml(result.name)} — ${fmtDist(result.distance)}`);
        points.push([result.lat, result.lng]);
      }
    }
    if (points.length > 1) gameMap.fitBounds(L.latLngBounds(points).pad(0.35));
    else if (points.length === 1) gameMap.setView(points[0], 6);
  }

  function renderResultsTable() {
    const body = document.getElementById('results-body');
    if (!body) return;
    const myId = currentPlayer() ? currentPlayer().id : null;
    body.innerHTML = state.round.results.map((result, index) => {
      const winner = index === 0 && result.score > 0;
      const you = result.id === myId;
      return `<tr class="${winner ? 'winner' : ''} ${you ? 'you-row' : ''}">
        <td>${index + 1}</td>
        <td>${escapeHtml(result.name)}${you ? ' <span class="you" style="color:var(--accent-2)">(you)</span>' : ''}</td>
        <td>${fmtDist(result.distance)}</td>
        <td>${result.score}</td>
        <td>${result.total}</td>
      </tr>`;
    }).join('');
  }

  // ---------- host controls ----------
  function hostControls() {
    if (!isHost()) return '';
    const status = state.round ? state.round.status : null;
    if (!state.round || status === 'finished') {
      const defaultDuration = state.room ? state.room.defaultDuration : 300;
      const durationOptions = [
        [60, '1 min'], [120, '2 min'], [180, '3 min'], [300, '5 min'], [600, '10 min'], [0, 'unlimited'],
      ].map(([value, label]) => `<option value="${value}"${value === defaultDuration ? ' selected' : ''}>${label}</option>`).join('');
      return `
        <div class="host-panel">
          <h3>${state.round ? 'Next round' : 'New round'}</h3>
          <p class="privacy-note">The photo is stored on our server and is only accessible to people who have this room's link. It's deleted automatically a week after the round ends.</p>
          <div class="file-row">
            <input type="file" id="round-photo" accept="image/*">
            <select id="duration" title="Time limit">${durationOptions}</select>
          </div>
          <p class="exif-note" id="exif-note"></p>
          <div class="target-row">
            <div class="map small" id="target-map"></div>
            <div class="coords" id="target-coords">Set the target: upload a photo with GPS, or click the map.</div>
          </div>
          <div class="toolbar"><button id="save-round">Save round</button></div>
        </div>`;
    }
    if (status === 'setup') {
      return `<div class="host-panel"><h3>Ready to start</h3><button id="start-btn">Start round</button></div>`;
    }
    return '';
  }

  function wireHostControls() {
    if (!isHost()) return;
    const status = state.round ? state.round.status : null;

    if (!state.round || status === 'finished') {
      const fileInput = document.getElementById('round-photo');
      const note = document.getElementById('exif-note');
      if (fileInput) fileInput.addEventListener('change', () => onPhotoSelect(fileInput.files[0], note));
      if (document.getElementById('save-round')) document.getElementById('save-round').addEventListener('click', saveRound);
      initTargetMap();
    } else if (status === 'setup') {
      const startButton = document.getElementById('start-btn');
      if (startButton) startButton.addEventListener('click', startRound);
    }
  }

  function initTargetMap() {
    if (targetMap) { targetMap.remove(); targetMap = null; }
    targetMarker = null;
    target = null;
    targetMap = L.map('target-map');
    mapTiles().addTo(targetMap);
    targetMap.setView([20, 0], 2);
    targetMap.on('click', (event) => {
      target = { lat: event.latlng.lat, lng: event.latlng.lng };
      updateTargetMarker();
    });
  }

  function updateTargetMarker() {
    if (!target) return;
    if (targetMarker) targetMarker.setLatLng([target.lat, target.lng]);
    else targetMarker = L.marker([target.lat, target.lng]).addTo(targetMap);
    const targetCoords = document.getElementById('target-coords');
    if (targetCoords) targetCoords.textContent = `Target: ${target.lat.toFixed(5)}, ${target.lng.toFixed(5)}`;
  }

  async function onPhotoSelect(file, note) {
    if (!file) return;
    note.className = 'exif-note warn';
    note.textContent = 'Reading photo…';
    const gps = await readGps(file);
    if (gps) {
      target = gps;
      updateTargetMarker();
      if (targetMap) targetMap.setView([gps.lat, gps.lng], 12);
      note.className = 'exif-note ok';
      note.textContent = `GPS found: ${gps.lat.toFixed(5)}, ${gps.lng.toFixed(5)}`;
    } else {
      note.className = 'exif-note warn';
      note.textContent = 'No GPS in photo — click the map to set the target.';
    }
  }

  async function readGps(file) {
    try {
      if (window.exifr && typeof exifr.gps === 'function') {
        const gps = await exifr.gps(file);
        if (gps && gps.latitude != null && gps.longitude != null) {
          return { lat: gps.latitude, lng: gps.longitude };
        }
      }
    } catch (error) { /* fall through to manual entry */ }
    return null;
  }

  // Convert HEIC/HEIF to JPEG (most browsers can't decode HEIC natively, and the
  // server rejects it), then downscale. Returns a JPEG blob ready to upload.
  async function preparePhoto(file) {
    let src = file;
    const isHeic = /image\/he[i][cf]/.test(file.type) || /\.(heic|heif)$/i.test(file.name || '');
    if (isHeic && typeof window.heic2any === 'function') {
      try {
        src = await window.heic2any({ blob: file, toType: 'image/jpeg', quality: 0.9 });
      } catch (error) {
        throw new Error('Could not read this HEIC photo. Try a JPEG or PNG instead.');
      }
    }
    return downscale(src);
  }

  function downscale(file, maxEdge = 1600, quality = 0.8) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const scale = Math.min(1, maxEdge / Math.max(img.width, img.height));
        const width = Math.round(img.width * scale);
        const height = Math.round(img.height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = width; canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        canvas.toBlob((blob) => resolve(blob || file), 'image/jpeg', quality);
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    });
  }

  async function saveRound() {
    const file = document.getElementById('round-photo').files[0];
    if (!file) { toast('Choose a photo first.'); return; }
    if (!target) { toast('Set the target location.'); return; }
    const saveButton = document.getElementById('save-round');
    saveButton.disabled = true;
    saveButton.textContent = 'Preparing photo…';
    try {
      const blob = await preparePhoto(file);
      saveButton.textContent = 'Saving…';
      const formData = new FormData();
      formData.append('photo', blob, (file.name.replace(/\.\w+$/, '') || 'photo') + '.jpg');
      const targetWrapped = wrapLng(target.lat, target.lng);
      formData.append('lat', targetWrapped.lat);
      formData.append('lng', targetWrapped.lng);
      formData.append('duration', document.getElementById('duration').value);
      await api('POST', `/api/rooms/${state.uuid}/rounds`, formData);
      toast('Round saved.');
      // The room.updated broadcast will re-render; also refresh for snappiness.
      loadState();
    } catch (error) {
      toast(error.message);
      saveButton.disabled = false;
      saveButton.textContent = 'Save round';
    }
  }

  async function startRound() {
    try {
      await api('POST', `/api/rooms/${state.uuid}/rounds/${state.round.id}/start`);
      loadState();
    } catch (error) { toast(error.message); }
  }

  async function reveal() {
    try {
      await api('POST', `/api/rooms/${state.uuid}/rounds/${state.round.id}/reveal`);
      loadState();
    } catch (error) { toast(error.message); }
  }

  // ---------- timer ----------
  function startTimer(endsAt) {
    if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
    const timerElement = document.getElementById('timer');
    if (!timerElement) return;
    if (!endsAt) {
      timerElement.textContent = '∞';
      timerElement.classList.remove('warn');
      return;
    }
    const end = new Date(endsAt).getTime();
    const tick = () => {
      const remain = Math.max(0, Math.round((end - Date.now()) / 1000));
      const minutes = Math.floor(remain / 60);
      const seconds = remain % 60;
      timerElement.textContent = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
      timerElement.classList.toggle('warn', remain <= 10);
      if (remain <= 0) {
        clearInterval(timerInterval);
        timerInterval = null;
        // Trigger reveal for snappiness; the scheduler is the backup.
        api('POST', `/api/rooms/${state.uuid}/rounds/${state.round.id}/reveal`).catch(() => {});
      }
    };
    tick();
    timerInterval = setInterval(tick, 1000);
  }

  // ---------- websocket ----------
  function connectWS() {
    if (pusher || typeof Pusher === 'undefined') return;
    const port = VAC.reverbPort
      ? parseInt(VAC.reverbPort, 10)
      : (location.port ? parseInt(location.port, 10) : (location.protocol === 'https:' ? 443 : 80));
    const host = VAC.reverbHost || location.hostname;

    pusher = new Pusher(VAC.reverbKey, {
      wsHost: host,
      forceTLS: location.protocol === 'https:',
      wsPort: port,
      wssPort: port,
      enabledTransports: ['ws', 'wss'],
      cluster: 'mt1',
      // Private channel auth (host pin view) goes through Laravel's
      // broadcasting/auth endpoint with the player token.
      authEndpoint: location.origin + '/broadcasting/auth',
      auth: { headers: { 'X-Player-Token': state.token } },
    });

    const roomChannel = pusher.subscribe('room-' + state.uuid);
    roomChannel.bind('room.updated', () => loadState());
    roomChannel.bind('round.started', () => loadState());
    roomChannel.bind('round.finished', () => loadState());
    roomChannel.bind('round.guess-submitted', (data) => {
      if (state.round && data.roundId === state.round.id) {
        const tallyElement = document.getElementById('tally');
        if (tallyElement) tallyElement.textContent = `${data.submitted} of ${data.total} submitted`;
      }
    });
    roomChannel.bind('subscription_succeeded', () => { /* connected */ });
  }

  // The host subscribes to a private channel to watch pins live.
  // (Auth for regular players is rejected server-side, so they never get it.)
  function syncHostChannel() {
    if (!pusher) return;
    if (isHost() && !hostChannel) {
      hostChannel = pusher.subscribe('private-room-' + state.uuid + '.host');
      hostChannel.bind('round.guess-placed', onGuessPlaced);
      hostChannel.bind('round.view-updated', (data) => {
        if (state.round && data.roundId === state.round.id) upsertViewCircle(data);
      });
    } else if (!isHost() && hostChannel) {
      pusher.unsubscribe('private-room-' + state.uuid + '.host');
      hostChannel = null;
    }
  }

  function onGuessPlaced(data) {
    if (!state.round || data.roundId !== state.round.id || !gameMap) return;
    let marker = hostGuessMarkers.get(data.playerId);
    if (marker) {
      marker.setLatLng([data.lat, data.lng]);
    } else {
      marker = L.marker([data.lat, data.lng]).addTo(gameMap).bindTooltip(escapeHtml(data.name));
      hostGuessMarkers.set(data.playerId, marker);
    }
    // Keep the new pin in view.
    if (!gameMap.getBounds().contains(marker.getLatLng())) {
      gameMap.fitBounds(gameMap.getBounds().extend(marker.getLatLng()).pad(0.3));
    }
    const tallyElement = document.getElementById('tally');
    if (tallyElement) tallyElement.textContent = `${data.submitted} of ${data.total} submitted`;
  }

  // ---------- host view circles ----------
  // The host sees a circle around each player's current viewport — a rough
  // "they are searching this area" indicator derived from center + zoom.
  const VIEW_COLORS = ['#2dd4bf', '#ff8a3d', '#f472b6', '#a78bfa', '#facc15', '#4ade80', '#60a5fa', '#fb923c'];

  function viewColor(playerId) {
    const playerIndex = state.players.findIndex((player) => player.id === playerId);
    return VIEW_COLORS[(playerIndex < 0 ? 0 : playerIndex) % VIEW_COLORS.length];
  }

  // Web Mercator: meters per screen pixel at a given latitude and zoom level.
  function metersPerPixel(lat, zoom) {
    return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom);
  }

  function upsertViewCircle(view) {
    if (!gameMap || view.lat == null || view.lng == null) return;
    const zoom = view.zoom ?? gameMap.getZoom();
    const widthPx = view.widthPx || gameMap.getSize().x;
    const radius = metersPerPixel(view.lat, zoom) * (widthPx / 2);

    let circle = hostViewCircles.get(view.playerId);
    if (circle) {
      circle.setLatLng([view.lat, view.lng]);
      circle.setRadius(radius);
    } else {
      const color = viewColor(view.playerId);
      circle = L.circle([view.lat, view.lng], {
        radius,
        color,
        weight: 2,
        opacity: 0.75,
        fillColor: color,
        fillOpacity: 0.12,
      }).addTo(gameMap);
      hostViewCircles.set(view.playerId, circle);
    }
    if (circle.getTooltip()) circle.setTooltipContent(escapeHtml(view.name));
    else circle.bindTooltip(escapeHtml(view.name), { direction: 'center' });
    // Keep the player's search area in view (same as pins): only pan when
    // the player has jumped outside the current viewport.
    if (!gameMap.getBounds().contains(circle.getLatLng())) {
      gameMap.fitBounds(gameMap.getBounds().extend(circle.getLatLng()).pad(0.3));
    }
  }

  // ---------- share bar ----------
  function wireShareBar() {
    const link = location.origin + '/r/' + state.uuid;
    const linkEl = document.getElementById('share-link');
    if (linkEl) linkEl.textContent = link;
    const copyButton = document.getElementById('copy-link');
    if (copyButton) copyButton.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(link); toast('Link copied!'); }
      catch (error) { toast(link); }
    });
  }

  // ---------- boot ----------
  function boot() {
    wireShareBar();
    if (!state.token) {
      renderJoin();
    } else {
      connectWS();
      loadState();
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
