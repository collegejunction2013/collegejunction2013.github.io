// =========================================================
// 1. SETTINGS — Your Archive.org Item IDs
// =========================================================
const FOLDERS = {
  songs: 'rcm-songs',
  jingles: 'rcm-jingles',
  ads: 'rcm-ads',
  adhan: 'rcm-adhan',
  islamic: 'rcl-islamic'
};

const CROSSFADE_SEC = 4;
const AD_PROBABILITY = 0.25;
const CITY = 'Dhaka';
const COUNTRY = 'Bangladesh';
const TIMEZONE_OFFSET_HRS = 6; // UTC+6 (Bangladesh)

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

const playerA = document.getElementById('player-a');
const playerB = document.getElementById('player-b');
const playBtn = document.getElementById('play-btn');
const clockEl = document.getElementById('clock');
const liveDot = document.getElementById('live-dot');

function getActivePlayer() { return activeSlot === 'a' ? playerA : playerB; }
function getStandbyPlayer() { return activeSlot === 'a' ? playerB : playerA; }

// =========================================================
// 3. BANGLADESH TIME (UTC+6)
// =========================================================
function getBdNow() {
  return new Date(Date.now() + TIMEZONE_OFFSET_HRS * 3600 * 1000);
}

function getBdDateKey() {
  const d = getBdNow();
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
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
  return `${h % 12 || 12}:${m}:${s} ${h >= 12 ? 'PM' : 'AM'}`;
}

// =========================================================
// 4. DETERMINISTIC RNG (Same playlist for all listeners)
// =========================================================
function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

// =========================================================
// 5. ARCHIVE.ORG FETCH
// =========================================================
function parseDuration(len) {
  if (!len) return 180;
  if (typeof len === 'string' && len.includes(':')) {
    const p = len.split(':').map(Number);
    if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
    if (p.length === 2) return p[0] * 60 + p[1];
  }
  const n = parseFloat(len);
  return Number.isFinite(n) && n > 1 ? n : 180;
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
// 6. PRAYER TIMES
// =========================================================
async function fetchPrayerTimes() {
  try {
    const d = getBdNow();
    const dateStr = `${d.getUTCDate()}-${d.getUTCMonth() + 1}-${d.getUTCFullYear()}`;
    const isFriday = d.getUTCDay() === 5; // 5 = Friday

    const res = await fetch(`https://api.aladhan.com/v1/timingsByCity/${dateStr}?city=${encodeURIComponent(CITY)}&country=${encodeURIComponent(COUNTRY)}&method=1&school=1`);
    const data = await res.json();
    const timings = data.data.timings;

    return ['Fajr', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'].map(name => {
      if (name === 'Dhuhr') {
        return {
          name: isFriday ? 'Jummah' : 'Dhuhr',
          // 12:15 PM on Fridays, 1:00 PM on all other days
          sec: isFriday ? (12 * 3600 + 15 * 60) : (13 * 3600)
        };
      }
      const [h, m] = timings[name].split(' ')[0].split(':').map(Number);
      return { name, sec: h * 3600 + m * 60 };
    });
  } catch (err) {
    return [];
  }
}

// =========================================================
// 7. BUILD 24-HOUR SCHEDULE
// =========================================================
function pickRandom(list, rand) {
  if (!list || list.length === 0) return null;
  return list[Math.floor(rand() * list.length)];
}

async function buildSchedule() {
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
    playBtn.disabled = true;
    playBtn.textContent = 'No songs found';
    return;
  }

  schedule = [];
  let t = 0;
  let prayerIdx = 0;
  let nextType = 'song';

  function pushTrack(track, type, wantFadeOut, nextPrayerSec) {
    if (!track) return { hitPrayer: false };
    const fadeAllowed = wantFadeOut && track.duration > CROSSFADE_SEC * 2;

    if (nextPrayerSec !== null && t + track.duration > nextPrayerSec) {
      schedule.push({ name: track.name, url: track.url, type, start: t, end: nextPrayerSec, fadeOut: false });
      t = nextPrayerSec;
      return { hitPrayer: true };
    }

    schedule.push({ name: track.name, url: track.url, type, start: t, end: t + track.duration, fadeOut: fadeAllowed });
    t += fadeAllowed ? (track.duration - CROSSFADE_SEC) : track.duration;
    return { hitPrayer: false };
  }

  while (t < 86400) {
    const nextPrayer = prayerIdx < prayers.length ? prayers[prayerIdx] : null;
    const nextPrayerSec = nextPrayer ? nextPrayer.sec : null;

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

      // Immediately after Adhan: 1 random ghazal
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

    if (nextType === 'song') {
      const song = pickRandom(songs, rand);
      const triggerAds = ads.length > 0 && rand() < AD_PROBABILITY;
      const wantFadeOut = !triggerAds && jingles.length > 0;
      const res = pushTrack(song, 'song', wantFadeOut, nextPrayerSec);
      if (res.hitPrayer) continue;
      if (triggerAds) {
        // Decide what comes after the last ad BEFORE pushing the ads
        const nextAfterAds = (jingles.length > 0 && rand() < 0.5) ? 'jingle' : 'song';
        const adCount = Math.floor(rand() * 3) + 1;

        for (let i = 0; i < adCount; i++) {
          const ad = pickRandom(ads, rand);
          // Fade out ONLY if this is the LAST ad AND a jingle comes next
          const isLastAd = (i === adCount - 1);
          const adFadeOut = isLastAd && (nextAfterAds === 'jingle');

          const adRes = pushTrack(ad, 'ad', adFadeOut, nextPrayerSec);
          if (adRes.hitPrayer) break;
        }
        nextType = nextAfterAds;
      } else {
        nextType = jingles.length > 0 ? 'jingle' : 'song';
      }
    } else {
      const jingle = pickRandom(jingles, rand);
      const res = pushTrack(jingle, 'jingle', true, nextPrayerSec);
      if (res.hitPrayer) continue;
      nextType = 'song';
    }
  }

  playBtn.disabled = false;
  playBtn.textContent = '▶ Play';
  updateDisplay(findIndexAtTime(getBdSeconds()));
}

// =========================================================
// 8. DISPLAY (SONGS ONLY) & CLEAN PLAYBACK
// =========================================================
function findIndexAtTime(sec) {
  return schedule.findIndex(item => sec >= item.start && sec < item.end);
}

function updateDisplay(idx) {
  if (idx < 0 || schedule.length === 0) return;

  // Find the active/most-recent SONG index for "Now Playing"
  let currentSongIdx = idx;
  if (schedule[currentSongIdx].type !== 'song') {
    for (let i = idx - 1; i >= 0; i--) {
      if (schedule[i].type === 'song') {
        currentSongIdx = i;
        break;
      }
    }
  }

  // Find the next 2 unique songs STRICTLY AFTER currentSongIdx
  const upcomingSongs = [];
  for (let i = currentSongIdx + 1; i < schedule.length && upcomingSongs.length < 2; i++) {
    if (schedule[i].type === 'song') {
      upcomingSongs.push(schedule[i]);
    }
  }

  const nowSong = schedule[currentSongIdx]?.type === 'song' ? schedule[currentSongIdx].name : '---';
  document.getElementById('track-0').textContent = nowSong;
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

function seekAndPlay(audioEl, url, offsetSec, volumeVal = 1) {
  const startAtOffset = () => {
    try {
      audioEl.currentTime = Math.max(0, offsetSec);
    } catch (_) {}
    audioEl.volume = volumeVal;
    audioEl.play().catch(() => {});
  };

  if (audioEl.src === url && audioEl.readyState >= 1) {
    startAtOffset();
  } else {
    audioEl.src = url;
    audioEl.volume = volumeVal;
    audioEl.addEventListener('loadedmetadata', startAtOffset, { once: true });
    audioEl.load();
  }
}

function playFromLiveTime() {
  const nowSec = getBdSeconds();
  const idx = findIndexAtTime(nowSec);
  if (idx === -1) return;

  stopBoth();
  currentIdx = idx;
  const track = schedule[idx];
  const offset = Math.max(0, nowSec - track.start);

  seekAndPlay(getActivePlayer(), track.url, offset, 1);
  updateDisplay(idx);
}

// =========================================================
// 9. REAL-TIME TICKER
// =========================================================
function runTicker() {
  clockEl.textContent = formatBdClock();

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

  if (liveIdx !== currentIdx && fadeStartedForIdx !== currentIdx) {
    playFromLiveTime();
    return;
  }

  const current = schedule[currentIdx];
  const next = schedule[currentIdx + 1];
  const active = getActivePlayer();
  const standby = getStandbyPlayer();

  // Preload next track 15 seconds early
  if (next && nextSlotPreloadedIdx !== currentIdx + 1 && (current.end - nowSec) <= 15) {
    if (standby.src !== next.url) {
      standby.src = next.url;
      standby.load();
    }
    standby.volume = current.fadeOut ? 0 : 1;
    nextSlotPreloadedIdx = currentIdx + 1;
  }

  if (current.fadeOut && next) {
    const timeLeft = current.end - nowSec;
    if (timeLeft <= CROSSFADE_SEC && timeLeft >= 0) {
      if (fadeStartedForIdx !== currentIdx) {
        fadeStartedForIdx = currentIdx;
        const nextOffset = Math.max(0, nowSec - next.start);
        seekAndPlay(standby, next.url, nextOffset, 0);
        updateDisplay(currentIdx + 1);
      }
      const progress = Math.max(0, Math.min(1, 1 - (timeLeft / CROSSFADE_SEC)));
      active.volume = 1 - progress;
      standby.volume = progress;
      return;
    }

    if (fadeStartedForIdx === currentIdx && nowSec >= current.end) {
      active.pause();
      active.volume = 1;
      standby.volume = 1;
      activeSlot = activeSlot === 'a' ? 'b' : 'a';
      currentIdx = currentIdx + 1;
      fadeStartedForIdx = -1;
      updateDisplay(currentIdx);
    }
  } else {
    // Always keep volume at 1 when not fading
    if (active.volume !== 1) active.volume = 1;

    if (nowSec >= current.end) {
      if (next) {
        active.pause();
        active.volume = 1;
        const nextOffset = Math.max(0, nowSec - next.start);
        seekAndPlay(standby, next.url, nextOffset, 1);
        activeSlot = activeSlot === 'a' ? 'b' : 'a';
        currentIdx = currentIdx + 1;
        updateDisplay(currentIdx);
      } else {
        playFromLiveTime();
      }
    }
  }
}

// =========================================================
// 10. BUTTON & STARTUP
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
    playBtn.textContent = '▶ Play';
    liveDot.classList.remove('playing');
  }
});

buildSchedule();
setInterval(runTicker, 250);
