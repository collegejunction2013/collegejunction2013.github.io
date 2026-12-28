// =========================================================
// 1. SETTINGS — Replace these with your exact Archive.org Item IDs
// =========================================================
const FOLDERS = {
  songs: 'rcm-songs',       // General songs
  jingles: 'rcm-jingles',   // Jingles
  ads: 'rcm-ads',           // Advertisements
  adhan: 'rcm-adhan',       // Adhan files (works with 1 or more)
  islamic: 'rcl-islamic'    // Bengali Islamic songs / ghazals
};

const CROSSFADE_SEC = 4;    // Seconds of overlap between songs & jingles
const AD_PROBABILITY = 0.25; // 25% chance of an ad break after a general song
const CITY = 'Dhaka';       // Used for Keraniganj/Dhaka prayer times
const COUNTRY = 'Bangladesh';
const TIMEZONE_OFFSET_HRS = 6; // UTC+6 (Bangladesh Standard Time)

// =========================================================
// 2. INTERNAL STATE
// =========================================================
let schedule = [];
let scheduleDateKey = '';
let isPlaying = false;
let currentIdx = -1;
let activeSlot = 'a';
let nextSlotPreloadedIdx = -1;
let fadeStartedForIdx = -1;
let tickTimer = null;

const playerA = document.getElementById('player-a');
const playerB = document.getElementById('player-b');
const playBtn = document.getElementById('play-btn');
const statusEl = document.getElementById('status');
const clockEl = document.getElementById('clock');
const liveDot = document.getElementById('live-dot');

function getActivePlayer() { return activeSlot === 'a' ? playerA : playerB; }
function getStandbyPlayer() { return activeSlot === 'a' ? playerB : playerA; }

// =========================================================
// 3. BANGLADESH TIME (UTC+6) HELPERS
// =========================================================
function getBdNow() {
  return new Date(Date.now() + TIMEZONE_OFFSET_HRS * 3600 * 1000);
}

function getBdDateKey() {
  const d = getBdNow();
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

function getBdSeconds() {
  const d = getBdNow();
  return d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds() + d.getUTCMilliseconds() / 1000;
}

function formatBdClock() {
  const d = getBdNow();
  const h = d.getUTCHours();
  const m = String(d.getUTCMinutes()).padStart(2, '0');
  const s = String(d.getUTCSeconds()).padStart(2, '0');
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return `Bangladesh Time: ${h12}:${m}:${s} ${ampm}`;
}

// =========================================================
// 4. DETERMINISTIC RANDOM NUMBER GENERATOR
//    (Makes every listener get the exact same playlist)
// =========================================================
function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

// =========================================================
// 5. FETCH ARCHIVE.ORG MP3 LIST & DURATIONS
// =========================================================
function parseDuration(len) {
  if (!len) return 180;
  if (typeof len === 'string' && len.includes(':')) {
    const parts = len.split(':').map(Number);
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
  }
  const num = parseFloat(len);
  return Number.isFinite(num) && num > 1 ? num : 180;
}

function cleanFileName(filename) {
  return filename
    .replace(/\.mp3$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchArchiveFolder(itemId) {
  try {
    const res = await fetch(`https://archive.org/metadata/${itemId}`);
    if (!res.ok) return [];
    const data = await res.json();
    if (!data.files) return [];

    return data.files
      .filter(f => f.name && f.name.toLowerCase().endsWith('.mp3'))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(f => ({
        name: cleanFileName(f.name),
        url: `https://archive.org/download/${itemId}/${encodeURIComponent(f.name)}`,
        duration: parseDuration(f.length)
      }));
  } catch (err) {
    console.warn(`Failed to load ${itemId}:`, err);
    return [];
  }
}

// =========================================================
// 6. FETCH DAILY PRAYER TIMES (ALADHAN API)
// =========================================================
async function fetchPrayerTimes() {
  try {
    const d = getBdNow();
    const dateStr = `${d.getUTCDate()}-${d.getUTCMonth() + 1}-${d.getUTCFullYear()}`;
    const url = `https://api.aladhan.com/v1/timingsByCity/${dateStr}?city=${encodeURIComponent(CITY)}&country=${encodeURIComponent(COUNTRY)}&method=1`;
    const res = await fetch(url);
    const data = await res.json();
    const timings = data.data.timings;

    return ['Fajr', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'].map(name => {
      const clean = timings[name].split(' ')[0];
      const [h, m] = clean.split(':').map(Number);
      return { name, sec: h * 3600 + m * 60 };
    });
  } catch (err) {
    console.warn('Prayer API fallback used:', err);
    return [];
  }
}

// =========================================================
// 7. BUILD THE 24-HOUR SYNCED SCHEDULE
// =========================================================
function pickRandom(list, rand) {
  if (!list || list.length === 0) return null;
  return list[Math.floor(rand() * list.length)];
}

async function buildSchedule() {
  statusEl.textContent = 'Fetching folders from Archive.org...';
  scheduleDateKey = getBdDateKey();
  const rand = makeRng(Number(scheduleDateKey));

  const [songs, jingles, ads, adhans, islamic, prayers] = await Promise.all([
    fetchArchiveFolder(FOLDERS.songs),
    fetchArchiveFolder(FOLDERS.jingles),
    fetchArchiveFolder(FOLDERS.ads),
    fetchArchiveFolder(FOLDERS.adhan),
    fetchArchiveFolder(FOLDERS.islamic),
    fetchPrayerTimes()
  ]);

  if (songs.length === 0) {
    statusEl.textContent = 'No MP3 files found in your songs folder. Check FOLDERS IDs in radio.js.';
    playBtn.disabled = true;
    return;
  }

  schedule = [];
  let t = 0; // Seconds since Bangladesh midnight (0 to 86400)
  let prayerIdx = 0;
  let nextType = 'song'; // Tracks what normal item comes next

  // Helper: adds a track and cuts it off at exact prayer second if needed
  function pushTrack(track, type, wantFadeOut, nextPrayerSec) {
    if (!track) return { hitPrayer: false };
    const fadeAllowed = wantFadeOut && track.duration > CROSSFADE_SEC * 2;

    if (nextPrayerSec !== null && t + track.duration > nextPrayerSec) {
      // Exact-second Adhan preemption: cut current track cleanly with NO fade
      schedule.push({
        name: track.name,
        url: track.url,
        type,
        start: t,
        end: nextPrayerSec,
        fadeOut: false
      });
      t = nextPrayerSec;
      return { hitPrayer: true };
    }

    schedule.push({
      name: track.name,
      url: track.url,
      type,
      start: t,
      end: t + track.duration,
      fadeOut: fadeAllowed
    });

    t += fadeAllowed ? (track.duration - CROSSFADE_SEC) : track.duration;
    return { hitPrayer: false };
  }

  while (t < 86400) {
    const nextPrayer = prayerIdx < prayers.length ? prayers[prayerIdx] : null;
    const nextPrayerSec = nextPrayer ? nextPrayer.sec : null;

    // 1. Check if it is exact Prayer Time -> Play Adhan immediately
    if (nextPrayerSec !== null && t >= nextPrayerSec) {
      const adhanTrack = pickRandom(adhans, rand);
      if (adhanTrack) {
        schedule.push({
          name: `${nextPrayer.name} Adhan - ${adhanTrack.name}`,
          url: adhanTrack.url,
          type: 'adhan',
          start: t,
          end: t + adhanTrack.duration,
          fadeOut: false
        });
        t += adhanTrack.duration;
      }

      // Immediately after Adhan: only 1 random ghazal
      if (islamic.length > 0) {
        const isl = pickRandom(islamic, rand);
        schedule.push({
          name: isl.name,
          url: isl.url,
          type: 'islamic',
          start: t,
          end: t + isl.duration,
          fadeOut: false
        });
        t += isl.duration;
      }
      
      prayerIdx++;
      nextType = jingles.length > 0 ? 'jingle' : 'song';
      continue;
    }

    // 2. Normal Song -> Jingle or Ad break
    if (nextType === 'song') {
      const song = pickRandom(songs, rand);
      const triggerAds = ads.length > 0 && rand() < AD_PROBABILITY;

      // NO fade-out if an ad break follows; fade-out if a jingle follows
      const wantFadeOut = !triggerAds && jingles.length > 0;
      const res = pushTrack(song, 'song', wantFadeOut, nextPrayerSec);
      if (res.hitPrayer) continue;

      if (triggerAds) {
        // Play 1, 2, or 3 consecutive ads (NO fade out)
        const adCount = Math.floor(rand() * 3) + 1;
        for (let i = 0; i < adCount; i++) {
          const ad = pickRandom(ads, rand);
          const adRes = pushTrack(ad, 'ad', false, nextPrayerSec);
          if (adRes.hitPrayer) break;
        }
        // After the last ad: randomly choose either a jingle or a song
        nextType = (jingles.length > 0 && rand() < 0.5) ? 'jingle' : 'song';
      } else {
        nextType = jingles.length > 0 ? 'jingle' : 'song';
      }
    } else {
      // Jingle -> Song (fades & overlaps into the next song)
      const jingle = pickRandom(jingles, rand);
      const res = pushTrack(jingle, 'jingle', true, nextPrayerSec);
      if (res.hitPrayer) continue;
      nextType = 'song';
    }
  }

  playBtn.disabled = false;
  playBtn.textContent = '▶ Play Live Radio';
  statusEl.textContent = 'Ready. Click Play to sync with live broadcast.';
  updateDisplay(findIndexAtTime(getBdSeconds()));
  // Preload the current live track so clicking Play starts faster
  const firstIdx = findIndexAtTime(getBdSeconds());
  if (firstIdx !== -1) {
    playerA.src = schedule[firstIdx].url;
    playerA.load();
}
}

// =========================================================
// 8. DISPLAY (0-2-1 ORDER) & PLAYBACK SYNC
// =========================================================
function findIndexAtTime(sec) {
  return schedule.findIndex(item => sec >= item.start && sec < item.end);
}

function updateDisplay(idx) {
  const t0 = schedule[idx];

  // Find only the next 2 items that are general songs (skip jingles/ads/etc.)
  const upcomingSongs = [];
  for (let i = idx + 1; i < schedule.length && upcomingSongs.length < 2; i++) {
    if (schedule[i].type === 'song') {
      upcomingSongs.push(schedule[i]);
    }
  }

  document.getElementById('track-0').textContent = t0 ? t0.name : 'Loading...';
  document.getElementById('track-1').textContent = upcomingSongs[0] ? upcomingSongs[0].name : '---';
  document.getElementById('track-2').textContent = upcomingSongs[1] ? upcomingSongs[1].name : '---';
}

function stopBoth() {
  playerA.pause();
  playerB.pause();
  playerA.volume = 1;
  playerB.volume = 1;
  nextSlotPreloadedIdx = -1;
  fadeStartedForIdx = -1;
}

function playFromLiveTime() {
  const nowSec = getBdSeconds();
  const idx = findIndexAtTime(nowSec);
  if (idx === -1) return;

  stopBoth();
  currentIdx = idx;
  const track = schedule[idx];
  const offset = Math.max(0, nowSec - track.start);

  const active = getActivePlayer();
  active.src = track.url;
  active.currentTime = offset;
  active.volume = 1;
  active.play().catch(() => {
    statusEl.textContent = 'Tap Play again to allow audio playback.';
  });

  updateDisplay(idx);
  statusEl.textContent = 'Synced live to Bangladesh time.';
}

// =========================================================
// 9. REAL-TIME TICKER (CROSSFADE, PRELOAD & ADHAN CUT)
// =========================================================
function runTicker() {
  clockEl.textContent = formatBdClock();

  // Rebuild schedule automatically at Bangladesh midnight
  if (getBdDateKey() !== scheduleDateKey && scheduleDateKey !== '') {
    buildSchedule().then(() => {
      if (isPlaying) playFromLiveTime();
    });
    return;
  }

  if (schedule.length === 0) return;

  const nowSec = getBdSeconds();
  const liveIdx = findIndexAtTime(nowSec);
  if (liveIdx === -1) return;

  if (!isPlaying) {
    updateDisplay(liveIdx);
    return;
  }

  // If user just drifted or Adhan preempted current track, jump cleanly
  if (liveIdx !== currentIdx && fadeStartedForIdx !== currentIdx) {
    playFromLiveTime();
    return;
  }

  const current = schedule[currentIdx];
  const next = schedule[currentIdx + 1];
  const active = getActivePlayer();
  const standby = getStandbyPlayer();

  // Preload next track into standby player ~10 seconds before transition
  if (next && nextSlotPreloadedIdx !== currentIdx + 1 && (current.end - nowSec) <= 20) {
    standby.src = next.url;
    standby.volume = current.fadeOut ? 0 : 1;
    standby.load();
    nextSlotPreloadedIdx = currentIdx + 1;
  }

  // Smooth Crossfade / Overlap (when fadeOut is true)
  if (current.fadeOut && next) {
    const timeLeft = current.end - nowSec;
    if (timeLeft <= CROSSFADE_SEC && timeLeft >= 0) {
      if (fadeStartedForIdx !== currentIdx) {
        fadeStartedForIdx = currentIdx;
        standby.currentTime = Math.max(0, nowSec - (next.start - CROSSFADE_SEC));
        standby.volume = 0;
        standby.play().catch(() => {});
        updateDisplay(currentIdx + 1);
      }
      const progress = 1 - (timeLeft / CROSSFADE_SEC); // 0 -> 1
      active.volume = Math.max(0, Math.min(1, 1 - progress));
      standby.volume = Math.max(0, Math.min(1, progress));
      return;
    }

    // Complete swap after overlap ends
    if (fadeStartedForIdx === currentIdx && nowSec >= current.end) {
      active.pause();
      active.volume = 1;
      standby.volume = 1;
      activeSlot = activeSlot === 'a' ? 'b' : 'a';
      currentIdx = currentIdx + 1;
      fadeStartedForIdx = -1;
      updateDisplay(currentIdx);
    }
  } else if (!current.fadeOut && nowSec >= current.end) {
    // Hard cut transition (Song->Ad, Ad->Ad, Ad->Song/Jingle, Adhan, Islamic)
    if (next) {
      active.pause();
      active.volume = 1;
      standby.currentTime = Math.max(0, nowSec - next.start);
      standby.volume = 1;
      standby.play().catch(() => {});
      activeSlot = activeSlot === 'a' ? 'b' : 'a';
      currentIdx = currentIdx + 1;
      updateDisplay(currentIdx);
    } else {
      playFromLiveTime();
    }
  }
}

// =========================================================
// 10. BUTTON HANDLER & STARTUP
// =========================================================
playBtn.addEventListener('click', () => {
  if (!isPlaying) {
    isPlaying = true;
    playBtn.textContent = '⏸ Pause';
    liveDot.classList.add('playing');
    playFromLiveTime();
  } else {
    isPlaying = false;
    stopBoth();
    playBtn.textContent = '▶ Play Live Radio';
    liveDot.classList.remove('playing');
    statusEl.textContent = 'Paused. Click Play to jump back to live.';
  }
});

buildSchedule();
tickTimer = setInterval(runTicker, 250);
