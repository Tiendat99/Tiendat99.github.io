/* ==========================================================================
   Tiendat99.github.io — Interactive Controller (Zero Dependencies)
   Features: EN/VI i18n, Filter & Sort, Live GitHub API Hydration (cached),
   Interactive Spec Drawer + Gallery Carousel + Keyboard Nav + Copy Toast
   ========================================================================== */

(function () {
  "use strict";

  const OWNER = "Tiendat99";
  const CACHE_KEY = "tiendat99_gh_live_v1";
  const CACHE_TTL_MS = 15 * 60 * 1000; // 15 min cache to respect unauth API limits
  const LANG_KEY = "tiendat99_lang";

  const state = {
    lang: localStorage.getItem(LANG_KEY) === "vi" ? "vi" : "en",
    filter: "all",
    sort: "featured",
    repos: window.PORTFOLIO_REPOS.map((r) => ({
      ...r,
      release: {
        ...r.release,
        assets: r.release.assets.map((a) => ({ ...a }))
      }
    })),
    activeDrawerId: null,
    activeGalleryIdx: 0,
    syncMode: "snapshot", // snapshot | loading | live | cached | error
    syncTimestamp: null
  };

  /* ------------------------------------------------------------------------
     Helpers
     ------------------------------------------------------------------------ */
  function t(key) {
    const dict = window.PORTFOLIO_I18N[state.lang] || window.PORTFOLIO_I18N.en;
    return dict[key] !== undefined ? dict[key] : window.PORTFOLIO_I18N.en[key] || key;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "—";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function formatDate(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
    return d.toLocaleDateString(state.lang === "vi" ? "vi-VN" : "en-US", {
      year: "numeric",
      month: "short",
      day: "numeric"
    });
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function inlineCode(text) {
    return text.replace(/`([^`]+)`/g, '<code class="mono" style="font-size:0.9em;color:#e6e3dd;background:rgba(255,255,255,0.06);padding:1px 5px;border-radius:3px;">$1</code>');
  }

  function labelForAsset(name) {
    if (/\.apk$/i.test(name)) return "Android APK";
    if (/win.*portable.*\.zip$/i.test(name) || /win64.*\.zip$/i.test(name) || /windows.*\.zip$/i.test(name)) return "Windows x64 ZIP";
    if (/\.exe$/i.test(name)) return "Windows EXE";
    if (/sha256/i.test(name)) return name;
    return name;
  }

  function isChecksumAsset(name) {
    return /sha256|checksum|sums/i.test(name);
  }

  function primaryDownloadAssets(repo) {
    return repo.release.assets.filter((a) => !isChecksumAsset(a.name));
  }

  function checksumAsset(repo) {
    return repo.release.assets.find((a) => isChecksumAsset(a.name)) || null;
  }

  function totalLatestDownloads(repo) {
    return repo.release.assets.reduce((acc, a) => acc + (a.downloadCount || 0), 0);
  }

  /* ------------------------------------------------------------------------
     Toast
     ------------------------------------------------------------------------ */
  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 2400);
  }

  /* ------------------------------------------------------------------------
     Filtering & Sorting
     ------------------------------------------------------------------------ */
  function getFilteredSortedRepos() {
    const list = state.repos.filter((r) =>
      state.filter === "all" ? true : r.category === state.filter
    );

    if (state.sort === "recent") {
      list.sort((a, b) => new Date(b.pushedAt) - new Date(a.pushedAt));
    } else if (state.sort === "smallest") {
      list.sort((a, b) => a.primarySizeBytes - b.primarySizeBytes);
    } else {
      // Featured preserves flagship dual-platform order
      const order = { gravityremote: 0, warpstation: 1, rustrestore: 2, backpaint: 3, xachandgo: 4 };
      list.sort((a, b) => (order[a.id] ?? 99) - (order[b.id] ?? 99));
    }
    return list;
  }

  /* ------------------------------------------------------------------------
     Renderers
     ------------------------------------------------------------------------ */
  function applyStaticI18n() {
    document.documentElement.lang = state.lang;
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.getAttribute("data-i18n");
      el.textContent = t(key);
    });
    document.querySelectorAll(".lang-btn").forEach((btn) => {
      const active = btn.getAttribute("data-lang") === state.lang;
      btn.setAttribute("aria-pressed", String(active));
    });
    updateFilterCounts();
    updateSyncStatus();
    updateHeroMetrics();
  }

  function updateFilterCounts() {
    const counts = {
      all: state.repos.length,
      dual: state.repos.filter((r) => r.category === "dual").length,
      windows: state.repos.filter((r) => r.category === "windows").length,
      android: state.repos.filter((r) => r.category === "android").length
    };
    Object.entries(counts).forEach(([k, v]) => {
      const el = document.querySelector(`[data-count="${k}"]`);
      if (el) el.textContent = String(v);
    });
  }

  function updateHeroMetrics() {
    const reposEl = document.getElementById("metric-repos");
    const relEl = document.getElementById("metric-releases");
    const footEl = document.getElementById("metric-footprint");
    const updEl = document.getElementById("metric-updated");

    const withRelease = state.repos.filter((r) => r.release && r.release.tag).length;
    if (reposEl) reposEl.textContent = String(state.repos.length).padStart(2, "0");
    if (relEl) relEl.textContent = `${String(withRelease).padStart(2, "0")} / ${String(state.repos.length).padStart(2, "0")}`;

    // Compute smallest Windows ZIP and smallest APK dynamically
    let minWin = Infinity;
    let minApk = Infinity;
    let latestPush = 0;

    state.repos.forEach((r) => {
      const ts = new Date(r.pushedAt).getTime();
      if (ts > latestPush) latestPush = ts;
      r.release.assets.forEach((a) => {
        if (/\.apk$/i.test(a.name) && a.size > 0 && a.size < minApk) minApk = a.size;
        if (/\.zip$/i.test(a.name) && a.size > 0 && a.size < minWin) minWin = a.size;
      });
    });

    if (footEl && Number.isFinite(minWin) && Number.isFinite(minApk)) {
      footEl.textContent = `${formatBytes(minWin)} / ${formatBytes(minApk)}`;
    }
    if (updEl && latestPush > 0) {
      updEl.textContent = formatDate(new Date(latestPush).toISOString());
    }
  }

  function updateSyncStatus() {
    const wrap = document.getElementById("sync-status");
    const text = document.getElementById("sync-text");
    if (!wrap || !text) return;

    wrap.classList.remove("live", "loading");
    if (state.syncMode === "live" || state.syncMode === "cached") {
      wrap.classList.add("live");
      const timeStr = state.syncTimestamp
        ? new Date(state.syncTimestamp).toLocaleTimeString(state.lang === "vi" ? "vi-VN" : "en-US", { hour: "2-digit", minute: "2-digit" })
        : "";
      const prefix = state.syncMode === "live" ? t("sync.live") : t("sync.cached");
      text.textContent = timeStr ? `${prefix} · ${timeStr}` : prefix;
    } else if (state.syncMode === "loading") {
      wrap.classList.add("loading");
      text.textContent = t("sync.loading");
    } else if (state.syncMode === "error") {
      text.textContent = `${t("sync.error")} · ${formatDate(window.PORTFOLIO_SNAPSHOT_DATE)}`;
    } else {
      text.textContent = `${t("sync.snapshot")} · ${formatDate(window.PORTFOLIO_SNAPSHOT_DATE)}`;
    }
  }

  function buildCardHtml(repo, isFeatured) {
    const dlAssets = primaryDownloadAssets(repo);
    const primaryAsset = dlAssets[0];
    const shotLabel = repo.coverType === "real" ? t("card.realShot") : t("card.conceptShot");
    const iconHtml = repo.icon
      ? `<img class="card-icon" src="${escapeHtml(repo.icon)}" alt="" width="24" height="24" loading="lazy" />`
      : "";
    const tagsHtml = repo.tags
      .slice(0, isFeatured ? 6 : 4)
      .map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`)
      .join("");

    const downloadBtn = primaryAsset
      ? `<a class="btn btn-primary btn-sm" href="${escapeHtml(primaryAsset.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t("card.release"))} &darr;</a>`
      : `<a class="btn btn-primary btn-sm" href="${escapeHtml(repo.release.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t("card.release"))} &#8599;</a>`;

    return `
      <article class="card ${isFeatured ? "card-featured" : ""}" data-repo-id="${escapeHtml(repo.id)}">
        <div class="card-media" role="button" tabindex="0" data-open="${escapeHtml(repo.id)}" aria-label="${escapeHtml(repo.name)} — ${escapeHtml(t("card.inspect"))}">
          <img src="${escapeHtml(repo.cover)}" alt="${escapeHtml(repo.name)} showcase" loading="${isFeatured ? "eager" : "lazy"}" />
          <span class="media-tag">${escapeHtml(shotLabel)}</span>
        </div>
        <div class="card-body">
          <div class="card-meta-row">
            <span class="card-platform">${escapeHtml(repo.platformLabel)}</span>
            <span class="version-tag">${escapeHtml(repo.release.tag)}</span>
          </div>
          <div class="card-title-row">
            ${iconHtml}
            <h3 class="card-title">${escapeHtml(repo.name)}</h3>
          </div>
          <p class="card-summary">${inlineCode(escapeHtml(repo.summary[state.lang]))}</p>
          <div class="card-tags">${tagsHtml}</div>
          <dl class="card-specs">
            <div class="card-spec">
              <dt>${escapeHtml(t("card.specSize"))}</dt>
              <dd>${escapeHtml(formatBytes(repo.primarySizeBytes))}</dd>
            </div>
            <div class="card-spec">
              <dt>${escapeHtml(t("card.specProtocol"))}</dt>
              <dd>${escapeHtml(repo.coreSpec)}</dd>
            </div>
            <div class="card-spec">
              <dt>${escapeHtml(t("card.specUpdated"))}</dt>
              <dd>${escapeHtml(formatDate(repo.release.publishedAt))}</dd>
            </div>
          </dl>
          <div class="card-actions">
            ${downloadBtn}
            <a class="btn btn-ghost btn-sm" href="${escapeHtml(repo.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t("card.source"))} &#8599;</a>
            <button type="button" class="btn-inspect" data-open="${escapeHtml(repo.id)}">
              <span>${escapeHtml(t("card.inspect"))}</span>
              <span aria-hidden="true">&rarr;</span>
            </button>
          </div>
        </div>
      </article>
    `;
  }

  function renderProjects() {
    const featuredEl = document.getElementById("projects-featured");
    const gridEl = document.getElementById("projects-grid");
    if (!featuredEl || !gridEl) return;

    const list = getFilteredSortedRepos();
    const showFeaturedSplit = state.filter === "all" && state.sort === "featured";

    if (showFeaturedSplit) {
      const featured = list.filter((r) => r.featured);
      const rest = list.filter((r) => !r.featured);
      featuredEl.innerHTML = featured.map((r) => buildCardHtml(r, true)).join("");
      gridEl.innerHTML = rest.map((r) => buildCardHtml(r, false)).join("");
    } else {
      featuredEl.innerHTML = "";
      gridEl.innerHTML = list.map((r) => buildCardHtml(r, false)).join("");
    }
  }

  function renderMatrix() {
    const tbody = document.getElementById("matrix-tbody");
    if (!tbody) return;
    tbody.innerHTML = state.repos
      .map(
        (r) => `
      <tr>
        <td>
          <button type="button" class="repo-cell-btn" data-open="${escapeHtml(r.id)}">
            <span>${escapeHtml(r.name)}</span>
            <span class="version-tag">${escapeHtml(r.release.tag)}</span>
          </button>
        </td>
        <td>${escapeHtml(r.matrix.stack)}</td>
        <td>${escapeHtml(r.matrix.ui)}</td>
        <td class="mono" style="font-size:11.5px;color:#c7c9ce;">${escapeHtml(r.matrix.security)}</td>
        <td>${escapeHtml(r.matrix.packaging)}</td>
        <td class="num mono">${escapeHtml(formatBytes(r.primarySizeBytes))}</td>
      </tr>`
      )
      .join("");
  }

  function renderReleases() {
    const tbody = document.getElementById("releases-tbody");
    if (!tbody) return;
    const sorted = [...state.repos].sort(
      (a, b) => new Date(b.release.publishedAt) - new Date(a.release.publishedAt)
    );

    tbody.innerHTML = sorted
      .map((r) => {
        const downloads = primaryDownloadAssets(r)
          .map(
            (a) =>
              `<a class="asset-link" href="${escapeHtml(a.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(a.label)} <span style="opacity:.6">(${escapeHtml(formatBytes(a.size))})</span> &darr;</a>`
          )
          .join("");
        const sum = checksumAsset(r);
        const sumHtml = sum
          ? `<a class="checksum-link" href="${escapeHtml(sum.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(sum.name)} &#8599;</a>`
          : `<span class="mono" style="color:var(--text-muted)">—</span>`;

        return `
        <tr>
          <td>
            <button type="button" class="repo-cell-btn" data-open="${escapeHtml(r.id)}">${escapeHtml(r.repo)}</button>
          </td>
          <td><a class="version-tag" href="${escapeHtml(r.release.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(r.release.tag)}</a></td>
          <td class="mono" style="font-size:12px;color:var(--text-secondary);white-space:nowrap;">${escapeHtml(formatDate(r.release.publishedAt))}</td>
          <td><div class="asset-links">${downloads}</div></td>
          <td>${sumHtml}</td>
          <td class="num mono" style="color:var(--text-muted);">${escapeHtml(r.license)}</td>
        </tr>`;
      })
      .join("");
  }

  /* ------------------------------------------------------------------------
     Spec Drawer
     ------------------------------------------------------------------------ */
  function openDrawer(repoId, updateHash = true) {
    const repo = state.repos.find((r) => r.id === repoId);
    if (!repo) return;

    state.activeDrawerId = repo.id;
    state.activeGalleryIdx = 0;

    renderDrawerContent(repo);

    const backdrop = document.getElementById("drawer-backdrop");
    backdrop.hidden = false;
    document.body.classList.add("drawer-open");
    requestAnimationFrame(() => backdrop.classList.add("open"));

    if (updateHash) {
      history.replaceState(null, "", `#project=${encodeURIComponent(repo.id)}`);
    }
    const closeBtn = document.getElementById("drawer-close");
    if (closeBtn) closeBtn.focus();
  }

  function closeDrawer() {
    const backdrop = document.getElementById("drawer-backdrop");
    if (!backdrop || backdrop.hidden) return;
    backdrop.classList.remove("open");
    document.body.classList.remove("drawer-open");
    state.activeDrawerId = null;
    if (location.hash.startsWith("#project=")) {
      history.replaceState(null, "", location.pathname + location.search);
    }
    setTimeout(() => {
      if (!state.activeDrawerId) backdrop.hidden = true;
    }, 240);
  }

  function cycleDrawer(delta) {
    if (!state.activeDrawerId) return;
    const idx = state.repos.findIndex((r) => r.id === state.activeDrawerId);
    const nextIdx = (idx + delta + state.repos.length) % state.repos.length;
    openDrawer(state.repos[nextIdx].id);
  }

  function renderDrawerContent(repo) {
    const kicker = document.getElementById("drawer-kicker");
    const title = document.getElementById("drawer-title");
    const body = document.getElementById("drawer-body");
    if (!kicker || !title || !body) return;

    kicker.textContent = `${t("drawer.kicker")} · ${repo.repo.toUpperCase()}`;
    title.textContent = repo.name;

    const currentShot = repo.gallery[state.activeGalleryIdx] || repo.gallery[0];
    const thumbsHtml =
      repo.gallery.length > 1
        ? `<div class="gallery-thumbs">${repo.gallery
            .map(
              (g, i) =>
                `<button type="button" class="thumb-btn ${i === state.activeGalleryIdx ? "active" : ""}" data-gallery-idx="${i}">${escapeHtml(g.label[state.lang])}</button>`
            )
            .join("")}</div>`
        : "";

    const archHtml = repo.arch
      .map(
        (node, idx) => `
        ${idx > 0 ? '<div class="arch-arrow" aria-hidden="true">&rarr;</div>' : ""}
        <div class="arch-node">
          <span class="arch-node-title">${escapeHtml(node.title)}</span>
          <span class="arch-node-desc">${escapeHtml(node.desc[state.lang])}</span>
        </div>`
      )
      .join("");

    const highlightsHtml = repo.highlights[state.lang]
      .map((item) => `<li>${inlineCode(item)}</li>`)
      .join("");

    const assetsRows = repo.release.assets
      .map(
        (a) => `
        <tr>
          <td><a class="checksum-link" style="color:var(--text)" href="${escapeHtml(a.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(a.name)} &darr;</a></td>
          <td class="mono" style="white-space:nowrap;">${escapeHtml(formatBytes(a.size))}</td>
          <td class="num mono" style="color:var(--text-secondary);">${escapeHtml(String(a.downloadCount || 0))} ${escapeHtml(t("drawer.dlCount"))}</td>
        </tr>`
      )
      .join("");

    const dlTotal = totalLatestDownloads(repo);

    body.innerHTML = `
      <div>
        <div class="gallery-stage">
          <img id="drawer-main-img" src="${escapeHtml(currentShot.src)}" alt="${escapeHtml(repo.name)} — ${escapeHtml(currentShot.label[state.lang])}" />
          <span class="media-tag">${escapeHtml(repo.coverType === "real" ? t("card.realShot") : t("card.conceptShot"))}</span>
        </div>
        ${thumbsHtml}
      </div>

      <dl class="drawer-meta-grid">
        <div>
          <dt>${escapeHtml(t("drawer.tag"))}</dt>
          <dd style="color:var(--accent);">${escapeHtml(repo.release.tag)}</dd>
        </div>
        <div>
          <dt>${escapeHtml(t("drawer.stars"))}</dt>
          <dd>${escapeHtml(String(repo.stars))}</dd>
        </div>
        <div>
          <dt>${escapeHtml(t("drawer.downloads"))}</dt>
          <dd>${escapeHtml(String(dlTotal))}</dd>
        </div>
        <div>
          <dt>${escapeHtml(t("drawer.license"))}</dt>
          <dd>${escapeHtml(repo.license)}</dd>
        </div>
      </dl>

      <section class="drawer-section">
        <h3>${escapeHtml(t("drawer.overview"))}</h3>
        <p class="drawer-desc">${inlineCode(escapeHtml(repo.overview[state.lang]))}</p>
      </section>

      <section class="drawer-section">
        <h3>${escapeHtml(t("drawer.architecture"))}</h3>
        <div class="arch-flow">${archHtml}</div>
      </section>

      <section class="drawer-section">
        <h3>${escapeHtml(t("drawer.highlights"))}</h3>
        <ul class="highlight-list">${highlightsHtml}</ul>
      </section>

      <section class="drawer-section">
        <h3>${escapeHtml(t("drawer.assets"))}</h3>
        <div class="table-wrap">
          <table class="spec-table" style="min-width:460px;">
            <tbody>${assetsRows}</tbody>
          </table>
        </div>
      </section>

      <section class="drawer-section">
        <h3>${escapeHtml(t("drawer.verify"))}</h3>
        <div class="code-box">
          <button type="button" class="copy-btn" data-copy-cmd="true">${escapeHtml(t("drawer.copy"))}</button>
          <pre id="drawer-cmd">${escapeHtml(repo.command)}</pre>
        </div>
      </section>

      <div class="drawer-cta-bar">
        <a class="btn btn-primary" href="${escapeHtml(repo.release.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t("drawer.allReleases"))}</a>
        <a class="btn btn-secondary" href="${escapeHtml(repo.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t("drawer.openRepo"))}</a>
      </div>
    `;
  }

  /* ------------------------------------------------------------------------
     Live GitHub API Hydration (with sessionStorage cache)
     ------------------------------------------------------------------------ */
  function mergeLiveData(payload) {
    if (!payload || !Array.isArray(payload.items)) return;
    payload.items.forEach((live) => {
      const target = state.repos.find((r) => r.repo.toLowerCase() === live.repo.toLowerCase());
      if (!target) return;
      if (typeof live.stars === "number") target.stars = live.stars;
      if (typeof live.forks === "number") target.forks = live.forks;
      if (live.pushedAt) target.pushedAt = live.pushedAt;
      if (live.release && live.release.tag) {
        target.release = {
          tag: live.release.tag,
          publishedAt: live.release.publishedAt,
          url: live.release.url,
          assets: (live.release.assets || []).map((a) => ({
            name: a.name,
            label: labelForAsset(a.name),
            size: a.size,
            downloadCount: a.downloadCount,
            url: a.url
          }))
        };
        const firstPrimary = primaryDownloadAssets(target)[0];
        if (firstPrimary && firstPrimary.size > 0) {
          target.primarySizeBytes = firstPrimary.size;
        }
      }
    });
  }

  async function hydrateFromGitHub(force = false) {
    if (!force) {
      try {
        const raw = sessionStorage.getItem(CACHE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Date.now() - parsed.ts < CACHE_TTL_MS) {
            mergeLiveData(parsed);
            state.syncMode = "cached";
            state.syncTimestamp = parsed.ts;
            renderAll();
            return;
          }
        }
      } catch (_) {
        /* ignore cache errors */
      }
    }

    state.syncMode = "loading";
    updateSyncStatus();

    try {
      const repoRes = await fetch(`https://api.github.com/users/${OWNER}/repos?per_page=100`);
      if (!repoRes.ok) throw new Error(`HTTP ${repoRes.status}`);
      const repoList = await repoRes.json();

      const items = await Promise.all(
        state.repos.map(async (local) => {
          const meta = repoList.find((x) => x.name.toLowerCase() === local.repo.toLowerCase());
          let releaseData = null;
          try {
            const relRes = await fetch(`https://api.github.com/repos/${OWNER}/${local.repo}/releases/latest`);
            if (relRes.ok) {
              const rel = await relRes.json();
              releaseData = {
                tag: rel.tag_name,
                publishedAt: rel.published_at,
                url: rel.html_url,
                assets: (rel.assets || []).map((a) => ({
                  name: a.name,
                  size: a.size,
                  downloadCount: a.download_count,
                  url: a.browser_download_url
                }))
              };
            }
          } catch (_) {
            /* keep snapshot release */
          }
          return {
            repo: local.repo,
            stars: meta ? meta.stargazers_count : local.stars,
            forks: meta ? meta.forks_count : local.forks,
            pushedAt: meta ? meta.pushed_at : local.pushedAt,
            release: releaseData
          };
        })
      );

      const payload = { ts: Date.now(), items };
      mergeLiveData(payload);
      try {
        sessionStorage.setItem(CACHE_KEY, JSON.stringify(payload));
      } catch (_) {
        /* ignore storage quota */
      }
      state.syncMode = "live";
      state.syncTimestamp = payload.ts;
      renderAll();
      if (state.activeDrawerId) {
        const active = state.repos.find((r) => r.id === state.activeDrawerId);
        if (active) renderDrawerContent(active);
      }
    } catch (_) {
      state.syncMode = "error";
      updateSyncStatus();
    }
  }

  function renderAll() {
    applyStaticI18n();
    renderProjects();
    renderMatrix();
    renderReleases();
  }

  /* ------------------------------------------------------------------------
     Event Binding
     ------------------------------------------------------------------------ */
  document.addEventListener("click", (e) => {
    // Open drawer trigger
    const openTrigger = e.target.closest("[data-open]");
    if (openTrigger) {
      openDrawer(openTrigger.getAttribute("data-open"));
      return;
    }

    // Language switch
    const langBtn = e.target.closest("[data-lang]");
    if (langBtn) {
      const next = langBtn.getAttribute("data-lang");
      if (next !== state.lang) {
        state.lang = next;
        try {
          localStorage.setItem(LANG_KEY, next);
        } catch (_) {}
        renderAll();
        if (state.activeDrawerId) {
          const active = state.repos.find((r) => r.id === state.activeDrawerId);
          if (active) renderDrawerContent(active);
        }
      }
      return;
    }

    // Filter buttons
    const filterBtn = e.target.closest("[data-filter]");
    if (filterBtn) {
      state.filter = filterBtn.getAttribute("data-filter");
      document.querySelectorAll(".filter-btn").forEach((b) => {
        const active = b === filterBtn;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", String(active));
      });
      renderProjects();
      return;
    }

    // Gallery thumbnail inside drawer
    const thumb = e.target.closest("[data-gallery-idx]");
    if (thumb && state.activeDrawerId) {
      const idx = Number(thumb.getAttribute("data-gallery-idx"));
      const repo = state.repos.find((r) => r.id === state.activeDrawerId);
      if (repo && repo.gallery[idx]) {
        state.activeGalleryIdx = idx;
        const mainImg = document.getElementById("drawer-main-img");
        if (mainImg) {
          mainImg.src = repo.gallery[idx].src;
          mainImg.alt = `${repo.name} — ${repo.gallery[idx].label[state.lang]}`;
        }
        document.querySelectorAll(".thumb-btn").forEach((b, i) => {
          b.classList.toggle("active", i === idx);
        });
      }
      return;
    }

    // Copy command button
    const copyBtn = e.target.closest("[data-copy-cmd]");
    if (copyBtn) {
      const pre = document.getElementById("drawer-cmd");
      if (pre && navigator.clipboard) {
        navigator.clipboard.writeText(pre.textContent || "").then(() => {
          showToast(t("drawer.copied"));
        }).catch(() => {});
      }
      return;
    }

    // Close drawer when clicking backdrop
    if (e.target.id === "drawer-backdrop") {
      closeDrawer();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      const openMedia = document.activeElement?.closest(".card-media[data-open]");
      if (openMedia) {
        e.preventDefault();
        openDrawer(openMedia.getAttribute("data-open"));
        return;
      }
    }
    if (!state.activeDrawerId) return;
    if (e.key === "Escape") closeDrawer();
    if (e.key === "ArrowRight") cycleDrawer(1);
    if (e.key === "ArrowLeft") cycleDrawer(-1);
  });

  document.getElementById("sort-select")?.addEventListener("change", (e) => {
    state.sort = e.target.value;
    renderProjects();
  });

  document.getElementById("drawer-close")?.addEventListener("click", closeDrawer);
  document.getElementById("drawer-prev")?.addEventListener("click", () => cycleDrawer(-1));
  document.getElementById("drawer-next")?.addEventListener("click", () => cycleDrawer(1));
  document.getElementById("refresh-api")?.addEventListener("click", () => hydrateFromGitHub(true));

  /* ------------------------------------------------------------------------
     Init
     ------------------------------------------------------------------------ */
  renderAll();

  // Support deep link #project=<id>
  if (location.hash.startsWith("#project=")) {
    const id = decodeURIComponent(location.hash.slice("#project=".length));
    if (state.repos.some((r) => r.id === id)) {
      openDrawer(id, false);
    }
  }

  // Hydrate live GitHub data quietly after initial paint
  hydrateFromGitHub(false);
})();
