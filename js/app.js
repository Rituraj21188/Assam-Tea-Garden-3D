/**
 * Main Application Orchestrator:
 * Coordinates 3D Point Cloud Engine & Ortho GIS Engine + Presentation Mode + Mobile Drawer.
 */
(async () => {
  let activeEngine = 'pcd';
  let manifest = null;

  try {
    const res = await fetch(new URL('data/cloud_manifest.json', window.location.href).href);
    if (res.ok) manifest = await res.json();
  } catch (_) {
    manifest = null;
  }

  const btnPcdTab = document.getElementById('tab-btn-pcd');
  const btnOrthoTab = document.getElementById('tab-btn-ortho');
  const threeContainer = document.getElementById('three-engine-container');
  const orthoContainer = document.getElementById('map-engine-container');
  const pcdGroup = document.getElementById('pcd-controls-group');
  const orthoGroup = document.getElementById('ortho-controls-group');
  const pcdToolbar = document.getElementById('pcd-toolbar');
  const bottomLeftHud = document.getElementById('bottom-left-hud');
  const platformTitle = document.getElementById('platform-title');
  const panelTitle = document.getElementById('panel-title');
  const panelIcon = document.getElementById('panel-icon');
  const recenterBtn = document.getElementById('btn-recenter');

  const controlsDrawer = document.getElementById('controls-drawer');
  const btnToggleDrawer = document.getElementById('btn-toggle-drawer');
  const btnCloseDrawer = document.getElementById('btn-close-drawer');
  const fabIcon = document.getElementById('fab-icon');

  let isDrawerOpen = false;
  function setDrawer(open) {
    isDrawerOpen = open;
    if (open) {
      controlsDrawer.classList.remove('translate-y-full');
      fabIcon.className = 'fa-solid fa-xmark';
    } else {
      controlsDrawer.classList.add('translate-y-full');
      fabIcon.className = 'fa-solid fa-sliders';
    }
  }
  btnToggleDrawer.addEventListener('click', () => setDrawer(!isDrawerOpen));
  btnCloseDrawer.addEventListener('click', () => setDrawer(false));

  // Presentation mode (Hide/Show HUD)
  const btnHideHud = document.getElementById('btn-hide-hud');
  const btnShowHud = document.getElementById('btn-show-hud');
  function setHudHidden(hidden) {
    document.querySelectorAll('.hud-element').forEach((el) => el.classList.toggle('hidden', hidden));
    btnShowHud.classList.toggle('hidden', !hidden);
  }
  btnHideHud.addEventListener('click', () => setHudHidden(true));
  btnShowHud.addEventListener('click', () => setHudHidden(false));
  window.addEventListener('keydown', (e) => {
    if (e.key.toLowerCase() === 'h' && !['INPUT', 'SELECT'].includes(document.activeElement?.tagName)) {
      const currentlyHidden = !btnShowHud.classList.contains('hidden');
      setHudHidden(!currentlyHidden);
    }
  });

  // Fullscreen toggle
  document.getElementById('btn-fullscreen').addEventListener('click', () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  });

  btnPcdTab.addEventListener('click', () => {
    activeEngine = 'pcd';
    btnPcdTab.className = 'px-3 py-1.5 md:px-4 md:py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 transition whitespace-nowrap';
    btnOrthoTab.className = 'px-3 py-1.5 md:px-4 md:py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 text-slate-400 hover:text-slate-200 transition whitespace-nowrap';

    threeContainer.classList.remove('hidden');
    orthoContainer.classList.add('hidden');
    pcdGroup.classList.remove('hidden');
    orthoGroup.classList.add('hidden');
    pcdToolbar.classList.remove('hidden');
    bottomLeftHud.classList.remove('hidden');

    platformTitle.innerText = 'Assam Tea Garden';
    platformTitle.className = 'font-bold tracking-wide text-[11px] uppercase text-emerald-400';
    panelTitle.innerText = '3D Point Cloud Controls';
    panelIcon.className = 'fa-solid fa-cube text-emerald-400 text-sm';
    recenterBtn.innerText = 'Reset View';

    window.TeaCloudViewer.setActive(true);
  });

  btnOrthoTab.addEventListener('click', async () => {
    activeEngine = 'ortho';
    btnOrthoTab.className = 'px-3 py-1.5 md:px-4 md:py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 bg-sky-500/20 text-sky-300 border border-sky-500/30 transition whitespace-nowrap';
    btnPcdTab.className = 'px-3 py-1.5 md:px-4 md:py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 text-slate-400 hover:text-slate-200 transition whitespace-nowrap';

    orthoContainer.classList.remove('hidden');
    threeContainer.classList.add('hidden');
    orthoGroup.classList.remove('hidden');
    pcdGroup.classList.add('hidden');
    pcdToolbar.classList.add('hidden');
    bottomLeftHud.classList.add('hidden');

    platformTitle.innerText = 'Ortho GIS';
    platformTitle.className = 'font-bold tracking-wide text-[11px] uppercase text-sky-400';
    panelTitle.innerText = 'GIS Layer Controls';
    panelIcon.className = 'fa-solid fa-layer-group text-sky-400 text-sm';
    recenterBtn.innerText = 'Recenter';

    window.TeaCloudViewer.setActive(false);
    await window.TeaOrthoViewer.init(manifest);
    window.TeaOrthoViewer.resize();
  });

  recenterBtn.addEventListener('click', () => {
    if (activeEngine === 'pcd') window.TeaCloudViewer.resetCamera();
    else window.TeaOrthoViewer.recenter();
    if (window.innerWidth < 768) setDrawer(false);
  });

  function handleResize() {
    if (activeEngine === 'pcd') window.TeaCloudViewer.resize();
    else window.TeaOrthoViewer.resize();
  }
  window.addEventListener('resize', handleResize);
  window.addEventListener('orientationchange', () => setTimeout(handleResize, 150));

  await window.TeaCloudViewer.init(manifest);
  await window.TeaDroneSim.init(window.TeaCloudViewer);
})();
