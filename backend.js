'use strict';

/* ==========================================================================
   BACKEND LAYER
   --------------------------------------------------------------------------
   This is the data-access boundary for the workspace. Today it reads the
   Firebase Realtime Database EXPORT that is embedded in this page (see the
   <script type="application/json" id="firebase-export"> tag), but it is
   written so the embedded read is the ONLY thing you'd swap to go live:

     const firebaseConfig = { ...your project config... };
     firebase.initializeApp(firebaseConfig);
     const db = firebase.database();

     async function readSnapshot() {
       const snap = await db.ref('accounts').once('value');
       return { accounts: snap.val() };
     }

   Replace Backend._readSnapshot's body with readSnapshot() above and
   everything downstream (parse(), the layout engine, the renderer) keeps
   working unchanged, because they only depend on the shape Firebase
   actually returns: accounts -> accountId -> profile /
   companyOnboardingSubmissions / uploadedDocuments -> docId -> rooms, crops.
   ========================================================================== */

const Backend = (() => {

  function _readSnapshot() {
    const tag = document.getElementById('firebase-export');
    if (!tag) throw new Error('No embedded Firebase export found on this page.');
    return JSON.parse(tag.textContent);
  }

  // Staged "fetch" so the UI has real phases to narrate while it builds the
  // flowchart. onPhase(key, label) fires before each simulated round trip.
  function fetchAccountTree(onPhase) {
    const phases = [
      ['connect',  'Connecting to Firebase\u2026',            320],
      ['auth',     'Authenticating account\u2026',             380],
      ['profile',  'Loading company profile\u2026',            360],
      ['docs',     'Reading uploaded site plans\u2026',         480],
      ['rooms',    'Linking rooms to the facility map\u2026',   460],
      ['machines', 'Linking machines to each room\u2026',       560],
    ];

    return new Promise((resolve, reject) => {
      let i = 0;
      const step = () => {
        if (i >= phases.length) {
          try {
            resolve(parse(_readSnapshot()));
          } catch (err) {
            reject(err);
          }
          return;
        }
        const [key, label, dur] = phases[i++];
        if (onPhase) onPhase(key, label);
        setTimeout(step, dur);
      };
      step();
    });
  }

  function pickLatestByKey(obj, key) {
    if (!obj) return null;
    let best = null, bestVal = -Infinity;
    Object.values(obj).forEach(v => {
      const val = Number(v && v[key]) || 0;
      if (best === null || val >= bestVal) { bestVal = val; best = v; }
    });
    return best;
  }

  function pickDocWithRooms(uploadedDocuments) {
    if (!uploadedDocuments) return null;
    const withRooms = Object.values(uploadedDocuments).filter(v => v && v.rooms);
    if (!withRooms.length) return null;
    withRooms.sort((a, b) => (a.uploadedAt || 0) - (b.uploadedAt || 0));
    return withRooms[withRooms.length - 1];
  }

  function roomSort(a, b) {
    const na = parseInt((a.id.match(/(\d+)$/) || [0, '0'])[1], 10);
    const nb = parseInt((b.id.match(/(\d+)$/) || [0, '0'])[1], 10);
    return na - nb;
  }

  function parse(raw) {
    const accounts = (raw && raw.accounts) || {};
    const accId = Object.keys(accounts)[0];
    if (!accId) throw new Error('Firebase export has no accounts node.');
    const acc = accounts[accId];

    const profile = acc.profile || {};
    const submission = pickLatestByKey(acc.companyOnboardingSubmissions, 'submittedAt');
    const onboarding = (submission && submission.onboardingData) || {};
    const doc = pickDocWithRooms(acc.uploadedDocuments);

    const company = {
      id: accId,
      name: onboarding.orgName || profile.displayName || 'Unnamed company',
      sector: onboarding.sector || null,
      hqCountry: onboarding.hqCountry || null,
      buildings: onboarding.totalBuildings || null,
      email: profile.email || null,
      photoURL: profile.photoURL || null,
      planFile: doc ? doc.fileName : null,
      planUpdated: doc ? doc.uploadedAtClient : null,
    };

    const rooms = [];
    if (doc && doc.rooms) {
      Object.entries(doc.rooms).forEach(([roomId, room]) => {
        const machines = [];
        if (room.machineRefs && room.machineRefs.length) {
          room.machineRefs.forEach(ref => {
            const crop = (doc.crops || {})[ref.machineNodeId] || null;
            machines.push({
              id: roomId + ':' + ref.machineNodeId,
              roomId,
              nodeId: ref.machineNodeId,
              name: ref.machineName || (crop && crop.name) || 'Machine',
              number: ref.machineNumber,
              image: crop ? crop.base64Data : null,
              detectedText: crop ? crop.detectedText : '',
              source: crop ? crop.source : '',
            });
          });
          machines.sort((a, b) => (a.number || 0) - (b.number || 0));
        }
        rooms.push({
          id: roomId,
          name: room.name || roomId,
          image: room.base64Data || null,
          source: room.source || '',
          machines,
        });
      });
    }
    rooms.sort(roomSort);

    const machineCount = rooms.reduce((n, r) => n + r.machines.length, 0);
    return { company, rooms, stats: { roomCount: rooms.length, machineCount } };
  }

  return { fetchAccountTree, parse };
})();
