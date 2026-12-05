/**
 * Post-deploy tests: run after each deploy (scripts/push.sh video-assets) and whenever something
 * looks wrong. Open this file in the Apps Script editor and press Run; runPostDeployTests is
 * preselected because it is the first function in the file. Results go to the execution log, and
 * the run is marked failed when a check fails.
 *
 * Every check only reads: nothing is written to the sheet, no job is started and no mail is sent.
 */
function runPostDeployTests() {
  const checks = postDeployChecks_();
  const check = checks.check;
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  check('Script Properties', function () {
    return scriptPropertiesCheck_(
      ['VIDEO_FOLDER_ID', 'IMAGES_FOLDER_ID', 'DMC_GCP_PROJECT', 'WATCH_FOLDER_ID', 'WATCH_RECIPIENTS'],
      ['DMC_REGION', 'DMC_JOB', 'PROBE_JOB', 'WATCH_SUBJECT_PREFIX', 'WATCH_RUN_AS',
        'PROXY_BUCKET', 'PROXY_KEY_ID', 'PROXY_KEY_SECRET', 'PROXY_JOB', VALIDATE_SECRET_KEY],
      // Written while a new clip is made (player.js) or images are normalised (images.js).
      [DRIVE_WATCH_STATE_KEY, VALIDATION_STATE_KEY, NEW_CLIP_JOBS_KEY, IMAGE_JOBS_KEY]);
  });

  check('Video Assets sheet', function () {
    const sheet = ss.getSheetByName(VIDEO_SHEET_NAME);
    if (!sheet) return { warn: `"${VIDEO_SHEET_NAME}" is missing; run Video → Lista videor i Google Drive` };
    const have = sheet.getRange(1, 1, 1, videoAssetHeaders_().length).getDisplayValues()[0];
    if (have.join('|') !== videoAssetHeaders_().join('|')) {
      throw new Error(`the headers are "${have.join('", "')}", not "${videoAssetHeaders_().join('", "')}"; ` +
        'run Video → Lista videor i Google Drive');
    }
    return `${Math.max(sheet.getLastRow() - 1, 0)} videos listed`;
  });

  check('Drive: Video folder', function () {
    return `"${DriveApp.getFolderById(requiredProperty_('VIDEO_FOLDER_ID')).getName()}"`;
  });

  check('Drive: production folders (Action dropdowns)', function () {
    const parts = INBOX_LISTS.map(function (l) {
      const names = productionFolderNames_(l);
      const folder = DriveApp.getFolderById(requiredProperty_(l.production)).getName();
      if (!names.length) throw new Error(`"${folder}" (${l.production}) has no subfolders to move ${l.sheet}'s files to`);
      return `${l.sheet} → "${folder}": ${names.join(', ')}`;
    });
    return parts.join('; ');
  });

  check('Drive: watched asset folder', function () {
    const watched = DriveApp.getFolderById(requiredProperty_('WATCH_FOLDER_ID'));
    const detail = `"${watched.getName()}", mails ${requiredProperty_('WATCH_RECIPIENTS')}`;
    // The subfolders whose new files refresh an inbox tab (inbox.js).
    const missing = INBOX_LISTS.filter(function (l) { return !watched.getFoldersByName(l.folder).hasNext(); })
      .map(function (l) { return `"${l.folder}" (for ${l.sheet})`; });
    if (missing.length) return { warn: `${detail}; no subfolder ${missing.join(', ')}` };
    return `${detail}; lists ` + INBOX_LISTS.map(function (l) { return `"${l.folder}" in ${l.sheet}`; }).join(' and ');
  });

  // Each recipient's job (recipients.js): its settings, and what its account and you may do. Its
  // service account needs this spreadsheet, the Video folder and any secret it reads.
  recipients_().forEach(function (recipient) {
    check(`${recipient.label}: Cloud Run job`, function () {
      const cfg = recipient.job();
      const r = cloudRunJobCheck_(cfg, recipient.checks.requiredEnv || [], recipient.checks.deployScript);
      return `${cfg.name} in ${cfg.project}/${cfg.region} ${recipient.checks.describe(r.env)}; ${r.lastRun}`;
    });

    check(`${recipient.label}: permissions`, function () {
      let video = null;
      try {
        video = DriveApp.getFolderById(requiredProperty_('VIDEO_FOLDER_ID'));
      } catch (e) { /* reported by "Drive: Video folder" */ }
      const cfg = recipient.job();
      const access = jobAccess_(cfg, video ? [{ id: video.getId(), name: video.getName(), role: 'reader' }] : []);
      const problems = access.problems.map(function (p) { return jobProblemText_(p, 'en'); });
      const notes = [];
      let secretChecked = false;
      if (access.account && recipient.checks.secretEnv) {
        // The secret named in the job's setting; its policy is readable only by Secret Manager admins.
        const container = ((access.job.template.template.containers) || [])[0] || {};
        const env = (container.env || []).filter(function (e) { return e.name === recipient.checks.secretEnv; })[0];
        const ref = env && env.valueSource && env.valueSource.secretKeyRef;
        if (ref) {
          const secret = String(ref.secret).split('/').pop();
          try {
            const policy = getSecretIamPolicy_(cfg.project, secret);
            const member = 'serviceAccount:' + access.account;
            const ok = (policy.bindings || []).some(function (b) {
              return b.role === 'roles/secretmanager.secretAccessor' && (b.members || []).indexOf(member) >= 0;
            });
            if (!ok) problems.push(`${access.account} may not read the secret ${secret} (roles/secretmanager.secretAccessor)`);
            secretChecked = true;
          } catch (e) {
            notes.push(`secret ${secret} not checked (no access to its policy)`);
          }
        }
      }
      if (problems.length) throw new Error(problems.join('; '));
      access.unchecked.forEach(function (name) { notes.push(`sharing of "${name}" not checked`); });
      const detail = `you may start the job; ${access.account} can edit this spreadsheet` +
        (video ? `, read "${video.getName()}"` : '') + (secretChecked ? ' and read the password' : '');
      return notes.length ? { warn: detail + '; ' + notes.join('; ') } : detail;
    });
  });

  check('Media probe: Cloud Run job', function () {
    const cfg = probeJob_();
    const r = cloudRunJobCheck_(cfg, [], 'scripts/deploy-media-probe.sh');
    return `${cfg.name} in ${cfg.project}/${cfg.region} probes the videos in Video Inbox; ${r.lastRun}`;
  });

  // The probe job's service account needs this spreadsheet and Inbox/Video; the person running
  // this (the watcher's account, for the automatic probing) needs permission to start the job.
  check('Media probe: permissions', function () {
    let folder = null;
    try {
      const found = DriveApp.getFolderById(requiredProperty_('WATCH_FOLDER_ID')).getFoldersByName('Video');
      if (found.hasNext()) folder = found.next();
    } catch (e) { /* reported by "Drive: watched asset folder" */ }
    let production = null;
    try {
      production = DriveApp.getFolderById(requiredProperty_('VIDEO_FOLDER_ID'));
    } catch (e) { /* reported by "Drive: Video folder" */ }
    // Writer on both: the job stores its results on the files it probes (Drive properties).
    const items = (folder ? [{ id: folder.getId(), name: folder.getName(), role: 'writer' }] : [])
      // Writer: the job stores results on the files there (Video → Analysera videor utan metadata).
      .concat(production ? [{ id: production.getId(), name: production.getName(), role: 'writer' }] : []);
    const access = jobAccess_(probeJob_(), items);
    const problems = access.problems.map(function (p) { return jobProblemText_(p, 'en'); });
    if (problems.length) throw new Error(problems.join('; '));
    const detail = `you may start the job; ${access.account} can edit this spreadsheet` +
      (folder ? `, edit Inbox/"${folder.getName()}"` : '') +
      (production ? ` and edit "${production.getName()}"` : '');
    const notes = access.unchecked.map(function (name) { return `sharing of "${name}" not checked`; });
    return notes.length ? { warn: detail + '; ' + notes.join('; ') } : detail;
  });

  // Video → Visa vald video (player.js): the job that makes proxies and trims, which you start; its
  // account reads the videos, saves trimmed and converted clips next to them and writes to the bucket.
  check('Video proxy: Cloud Run job', function () {
    const bucket = optionalProperty_('PROXY_BUCKET', '');
    if (!bucket) return { warn: 'PROXY_BUCKET is not set, so Video → Visa vald video does not work (docs/video-proxy.md)' };
    const cfg = proxyJob_();
    const job = getCloudRunJob_(cfg);
    const container = ((job.template && job.template.template && job.template.template.containers) || [])[0] || {};
    const env = {};
    (container.env || []).forEach(function (e) { env[e.name] = e.value; });
    if (env.BUCKET !== bucket) {
      throw new Error(`job ${cfg.name} writes to bucket ${env.BUCKET || '(none)'}, not PROXY_BUCKET ${bucket}; ` +
        'set BUCKET in services/video-proxy/job.env and run scripts/deploy-video-proxy.sh');
    }
    if (env.SPREADSHEET_ID !== ss.getId()) {
      throw new Error(`job ${cfg.name} writes Ready for edit to spreadsheet ${env.SPREADSHEET_ID || '(none)'}, not this one ` +
        `(${ss.getId()}); set SPREADSHEET_ID in services/video-proxy/job.env and run scripts/deploy-video-proxy.sh`);
    }
    const problems = [];
    if (cloudRunJobPermissions_(cfg, ['run.jobs.runWithOverrides']).indexOf('run.jobs.runWithOverrides') < 0) {
      problems.push(`${Session.getEffectiveUser().getEmail()} may not start the job; grant roles/run.jobsExecutorWithOverrides on ${cfg.name}`);
    }
    const account = (job.template && job.template.template && job.template.template.serviceAccount) || '';
    const folders = [];
    try {
      folders.push(DriveApp.getFolderById(requiredProperty_('VIDEO_FOLDER_ID')));
    } catch (e) { /* reported by "Drive: Video folder" */ }
    try {
      const found = DriveApp.getFolderById(requiredProperty_('WATCH_FOLDER_ID')).getFoldersByName('Video');
      if (found.hasNext()) folders.push(found.next());
    } catch (e) { /* reported by "Drive: watched asset folder" */ }
    try {
      folders.push(DriveApp.getFolderById(requiredProperty_('IMAGES_FOLDER_ID'))); // Bilder → Normalisera bilder
    } catch (e) { /* reported with the Script Properties */ }
    const unchecked = [];
    if (account) {
      // Editor of this spreadsheet: the job writes Ready for edit in Video Inbox.
      try {
        if (driveRoleRank_(driveRoleOf_(ss.getId(), account)) < driveRoleRank_('writer')) {
          problems.push(`this spreadsheet is not shared with ${account} as Editor (it writes Ready for edit)`);
        }
      } catch (e) {
        unchecked.push('sharing of this spreadsheet not checked');
      }
      folders.forEach(function (f) {
        let role;
        try {
          role = driveRoleOf_(f.getId(), account);
        } catch (e) {
          unchecked.push(`sharing of "${f.getName()}" not checked`);
          return;
        }
        // Editor (Contributor in a shared drive): the job saves new clips, and overwrites normalised images.
        if (driveRoleRank_(role) < driveRoleRank_('writer')) {
          problems.push(`"${f.getName()}" is not shared with ${account} as Editor (it saves new clips and normalised images there)`);
        }
      });
    } else {
      unchecked.push('sharing not checked (the job has no service account of its own)');
    }
    if (problems.length) throw new Error(problems.join('; '));
    const last = job.latestCreatedExecution || {};
    const detail = `${cfg.name} in ${cfg.project}/${cfg.region} writes to gs://${bucket}; you may start it` +
      (account && folders.length ? `; ${account} can edit this spreadsheet, ${folders.map(function (f) { return '"' + f.getName() + '"'; }).join(' and ')}` : '') +
      `; ${last.createTime ? `last run ${last.createTime}${last.completionStatus ? ' ' + last.completionStatus : ''}` : 'never run'}`;
    return unchecked.length ? { warn: detail + '; ' + unchecked.join('; ') } : detail;
  });

  // The web endpoint the probe job asks to validate (webApp.js). Only read: it is not called.
  check('Web app: validation when probed', function () {
    const later = 'the Action dropdowns wait for the watcher (docs/media-probe.md, "Validating as soon as the probe is done")';
    if (!optionalProperty_(VALIDATE_SECRET_KEY, '')) return { warn: `${VALIDATE_SECRET_KEY} is not set, so ${later}` };
    const url = ScriptApp.getService().getUrl();
    if (!url) return { warn: `not deployed as a web app, so ${later}` };
    return `deployed at ${url}; the probe job needs this address (VALIDATE_URL) and the same secret`;
  });

  // The key the player's links are signed with: reading a status that is not there must give "not
  // found" (404), which takes a valid signature and permission to read the bucket.
  check('Video proxy: signing key', function () {
    const missing = ['PROXY_BUCKET', 'PROXY_KEY_ID', 'PROXY_KEY_SECRET'].filter(function (k) { return !optionalProperty_(k, ''); });
    if (missing.length) return { warn: `not set: ${missing.join(', ')}, so Video → Visa vald video does not work (docs/video-proxy.md)` };
    const cfg = proxyConfig_();
    const res = UrlFetchApp.fetch(signedStorageUrl_(cfg, 'GET', 'proxies/post-deploy-check.json', 300, new Date()),
      { muteHttpExceptions: true });
    const code = res.getResponseCode();
    if (code !== 404 && code !== 200) throw new Error(storageErrorText_(code, res.getContentText(), cfg.bucket));
    return `links to gs://${cfg.bucket} are signed and accepted`;
  });

  check('Video Profiles', function () {
    const sheet = ss.getSheetByName(PROFILES_SHEET);
    if (!sheet) return { warn: `no "${PROFILES_SHEET}" tab, so the videos are not validated` };
    const inbox = ss.getSheetByName('Video Inbox');
    const inboxHeaders = inbox
      ? inbox.getRange(1, 1, 1, inbox.getLastColumn()).getDisplayValues()[0].map(function (h) { return String(h).trim(); })
      : ['Drive file ID', 'Name', 'Drive modified', 'Size'].concat(PROBE_HEADERS);
    const profiles = readProfiles_(sheet, inboxHeaders);
    const warnings = [];
    if (profiles.unknown.length) {
      warnings.push(`columns that name no Video Inbox column (ignored): ${profiles.unknown.join(', ')}`);
    }
    if (!profiles.columns.some(function (c) { return /^codec$/i.test(c.header); })) warnings.push('no Codec column');
    const detail = `${profiles.list.length} profiles (${profiles.list.map(function (p) { return p.name; }).join(', ')}), ` +
      `checking ${profiles.columns.map(function (c) { return c.header; }).join(', ')}`;
    if (!profiles.list.length) return { warn: `no profiles in "${PROFILES_SHEET}"` };
    return warnings.length ? { warn: detail + '; ' + warnings.join('; ') } : detail;
  });

  // getProjectTriggers lists only the triggers of the user running this, so a trigger someone
  // else installed shows up as missing (a warning, not a failure).
  check('Triggers', function () {
    const triggers = ScriptApp.getProjectTriggers();
    const has = triggers.some(function (t) { return t.getHandlerFunction() === 'checkForNewAssets'; });
    const hasEdit = triggers.some(function (t) {
      return t.getHandlerFunction() === 'handleEdit' && t.getTriggerSourceId() === ss.getId();
    });
    // The watcher should run as WATCH_RUN_AS only; other accounts' triggers remove themselves.
    const runAs = optionalProperty_('WATCH_RUN_AS', '').trim();
    const me = Session.getEffectiveUser().getEmail();
    const watcherIsMine = !runAs || me.toLowerCase() === runAs.toLowerCase();
    const warnings = [];
    if (!hasEdit) {
      warnings.push('handleEdit is not installed by you (run installEditTrigger): the Action dropdowns do nothing without it');
    }
    if (watcherIsMine && !has) warnings.push('checkForNewAssets is not installed by you (run installWatcherTrigger)');
    if (!watcherIsMine && has) {
      warnings.push(`you have a checkForNewAssets trigger, but the watcher runs as ${runAs}; it removes itself on its next run`);
    }
    if (!runAs) warnings.push('WATCH_RUN_AS is not set, so every user\'s checkForNewAssets trigger runs the watcher');
    if (warnings.length) return { warn: warnings.join('; ') };
    return 'handleEdit and ' + (watcherIsMine
      ? `checkForNewAssets (WATCH_RUN_AS: the watcher runs as you, ${runAs})`
      : `not checkForNewAssets (WATCH_RUN_AS: the watcher runs as ${runAs})`);
  });

  return checks.finish();
}

/**
 * Reads a Cloud Run job that works on this spreadsheet and checks its settings: every name in
 * required, and SPREADSHEET_ID being this spreadsheet. Returns { env (secrets as "(secret)"),
 * lastRun ("never run" or "last run <time> <status>") }; throws naming what is wrong.
 */
function cloudRunJobCheck_(cfg, required, deployScript) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const job = getCloudRunJob_(cfg);
  const container = ((job.template && job.template.template && job.template.template.containers) || [])[0] || {};
  const env = {};
  (container.env || []).forEach(function (e) { env[e.name] = e.value === undefined ? '(secret)' : e.value; });
  const missing = required.concat(['SPREADSHEET_ID']).filter(function (k) { return !env[k]; });
  if (missing.length) throw new Error(`job ${cfg.name} has no ${missing.join(', ')}`);
  if (env.SPREADSHEET_ID !== ss.getId()) {
    throw new Error(`job ${cfg.name} writes its status to spreadsheet ${env.SPREADSHEET_ID}, not this one ` +
      `(${ss.getId()}); set SPREADSHEET_ID in job.env and run ${deployScript}`);
  }
  // latestCreatedExecution is {} until the job has run.
  const last = job.latestCreatedExecution || {};
  return {
    env: env,
    lastRun: last.createTime ? `last run ${last.createTime}${last.completionStatus ? ' ' + last.completionStatus : ''}` : 'never run',
  };
}
