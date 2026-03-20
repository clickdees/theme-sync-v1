// ==========================================
// 1. Authentication & Store Data Helpers
// ==========================================

const CSRF_TOKEN = 'lXwerLzKRh-bR8YEBSKIyIeHf_9BZFdSuTw71g'; // Look for it in the theme editors header in the network tab of the browser console
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));



const getStoreName = () => {
  // Extracts 'bree-lab' from https://admin.shopify.com/store/bree-lab/themes
  const pathParts = window.location.pathname.split('/');
  const storeIndex = pathParts.indexOf('store');
  if (storeIndex !== -1 && pathParts.length > storeIndex + 1) {
    return pathParts[storeIndex + 1];
  }
  return window.location.hostname.split('.')[0]; // Fallback
};

const getPublicApiUrl = () => {
  return window.location.pathname.startsWith('/store/') 
    ? `/store/${getStoreName()}/admin/api/2026-01` 
    : `/admin/api/2026-01`; 
};

// Standard REST Fetch (Used safely for reading data via GET)
const shopifyFetch = async (path, options = {}) => {
  const url = `${getPublicApiUrl()}/${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'X-CSRF-Token': CSRF_TOKEN,
      'X-Requested-With': 'XMLHttpRequest',
      ...(options.headers || {})
    }
  });
  return await res.json();
};


// ==========================================
// 2. State & Logic
// ==========================================
let themes =[];

const loadThemes = async () => {
  try {
    const data = await shopifyFetch('themes.json');
    themes = data.themes ||[];
    
    const liveSelect = document.getElementById('sts-live-theme');
    const targetSelect = document.getElementById('sts-target-theme');
    
    liveSelect.innerHTML = '';
    targetSelect.innerHTML = '';

    themes.forEach(t => {
      const option = `<option value="${t.id}">${t.name} (${t.role})</option>`;
      liveSelect.innerHTML += option;
      targetSelect.innerHTML += option;
    });
  } catch (err) {
    console.error("[ThemeSync] Failed to load themes:", err);
  }
};

const compareThemes = async () => {
  const liveId = document.getElementById('sts-live-theme').value;
  const targetId = document.getElementById('sts-target-theme').value;
  const resultsDiv = document.getElementById('sts-results');
  
  resultsDiv.innerHTML = '<p>Comparing assets... please wait.</p>';

  try {
    const [liveData, targetData] = await Promise.all([
      shopifyFetch(`themes/${liveId}/assets.json`),
      shopifyFetch(`themes/${targetId}/assets.json`)
    ]);

    const liveAssets = liveData.assets ||[];
    const targetAssets = targetData.assets ||[];
    
    const differences = liveAssets.filter(liveAsset => {
      const targetAsset = targetAssets.find(a => a.key === liveAsset.key);
      if (!targetAsset) return true;
      return new Date(liveAsset.updated_at) > new Date(targetAsset.updated_at);
    });

    if (differences.length === 0) {
      resultsDiv.innerHTML = '<p style="color: green; font-weight: bold;">Themes are perfectly in sync!</p>';
      return;
    }

    let html = `
      <div style="display: flex; justify-content: space-between; align-items: center; margin-top:20px; border-bottom: 2px solid #ebebeb; padding-bottom: 10px;">
        <h3 style="margin: 0;">Outdated Assets (${differences.length})</h3>
        <button id="sts-sync-all-btn" class="sts-btn" style="width: auto; padding: 6px 12px;">Sync All</button>
      </div>
      <div id="sts-asset-list">
    `;

    differences.forEach(asset => {
      const safeId = asset.key.replace(/[^a-zA-Z0-9]/g, '-');
      html += `
        <div class="sts-list-item" id="asset-row-${safeId}">
          <span style="word-break: break-all; padding-right: 10px;">${asset.key}</span>
          <button class="sts-sync-single-btn" data-key="${asset.key}" data-safe-id="${safeId}" style="padding: 4px 8px; cursor:pointer;">Sync</button>
        </div>
      `;
    });
    
    html += `</div>`;
    resultsDiv.innerHTML = html;

    document.getElementById('sts-sync-all-btn').addEventListener('click', () => syncAllAssets(liveId, targetId, differences));
    
    document.querySelectorAll('.sts-sync-single-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const assetKey = e.target.getAttribute('data-key');
        const safeId = e.target.getAttribute('data-safe-id');
        syncSingleAsset(liveId, targetId, assetKey, e.target);
      });
    });

  } catch (err) {
    console.error("[ThemeSync] Error during comparison:", err);
    resultsDiv.innerHTML = '<p style="color: red;">Error comparing themes. Check console.</p>';
  }
};

// ==========================================
// 3. The "Save Button" App Proxy Sync Logic
// ==========================================

const syncSingleAsset = async (liveId, targetId, assetKey, btnElement) => {
  console.log(`\n[ThemeSync] ---> App Proxy Sync initiating for: ${assetKey}`);
  btnElement.innerText = "Syncing...";
  btnElement.disabled = true;

  try {
    // 1. Fetch file content from live theme (GET requests are safe)
    const assetData = await shopifyFetch(`themes/${liveId}/assets.json?asset[key]=${encodeURIComponent(assetKey)}`);
    const asset = assetData.asset;
    if (!asset) throw new Error("File not found in Live theme.");

    // 2. Prepare payload 
    let bodyInput;
    if (asset.value !== undefined) {
      // For text files (.liquid, .json, .css, .js)
      bodyInput = { type: "TEXT", value: asset.value }; 
    } else {
      console.log(`[ThemeSync] Fetching binary from CDN...`);
      let base64 = asset.attachment;
      if (asset.src) {
        const binaryRes = await fetch(asset.src);
        const blob = await binaryRes.blob();
        base64 = await new Promise(resolve => {
          const reader = new FileReader();
          reader.onloadend = () => resolve(reader.result.split(',')[1]);
          reader.readAsDataURL(blob);
        });
      }
      // For binary files (images, fonts)
      bodyInput = { type: "BASE64", value: base64 }; 
    }

    // 3. Define the exact GraphQL mutation required for the app_proxy
    const mutationQuery = `
      mutation ThemeFilesUpsert($themeId: ID!, $files:[OnlineStoreThemeFilesUpsertFileInput!]!) {
        themeFilesUpsert(themeId: $themeId, files: $files) {
          upsertedThemeFiles {
            filename
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

    // 4. Fire the EXACT request the Shopify editor uses
    const storeName = getStoreName();
    const proxyUrl = `/api/app_proxy/${storeName}?operation=ThemeFilesUpsert&version=unstable`;
    
    const res = await fetch(proxyUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'x-csrf-token': CSRF_TOKEN, // Look for it in the theme editors header in the network tab of the browser console
        'x-online-store-web': '1',
        'x-shopify-app-id': '580111',
        'x-shopify-extension-id': '650f1a14fa979ec5c74d063e968411d4-online_store',  //can be found the network tab request header
        'x-shopify-instance-id': '1',
        'x-theme-code-editor': '1'
      },
      body: JSON.stringify({
        operationName: "ThemeFilesUpsert",
        variables: {
          themeId: `gid://shopify/OnlineStoreTheme/${targetId}`,
          files:[{ filename: assetKey, body: bodyInput }]
        },
        query: mutationQuery // <--- ADDED THIS BACK to fix the "Required parameter missing" error
      })
    });

    const json = await res.json();
    console.log(`[ThemeSync] Response for ${assetKey}:`, json);

    // Error handling
    if (!res.ok) throw new Error(`HTTP ${res.status} - ${res.statusText}`);
    if (json.errors) throw new Error(JSON.stringify(json.errors));
    
    const userErrors = json.data?.themeFilesUpsert?.userErrors ||[];
    if (userErrors.length > 0) {
      throw new Error(userErrors.map(e => e.message).join(' | '));
    }

    console.log(`[ThemeSync] ✅ Successfully saved ${assetKey}`);
    btnElement.innerText = "Done";
    btnElement.style.backgroundColor = "#e4f0e9";
    btnElement.style.color = "#008060";
    return true;

  } catch (err) {
    console.error(`[ThemeSync] ❌ Failed:`, err.message);
    btnElement.innerText = "Failed";
    btnElement.style.color = "red";
    return false;
  }
};

const syncAllAssets = async (liveId, targetId, differences) => {
  const mainBtn = document.getElementById('sts-sync-all-btn');
  mainBtn.innerText = "Syncing All...";
  mainBtn.disabled = true;

  let successCount = 0;
  let failCount = 0;

  for (let i = 0; i < differences.length; i++) {
    const asset = differences[i];
    const safeId = asset.key.replace(/[^a-zA-Z0-9]/g, '-');
    const btnElement = document.querySelector(`.sts-sync-single-btn[data-safe-id="${safeId}"]`);
    
    if (btnElement && btnElement.innerText !== "Done") {
      const success = await syncSingleAsset(liveId, targetId, asset.key, btnElement);
      if (success) successCount++;
      else failCount++;

      await sleep(500); 
    }
  }

  mainBtn.innerText = "Finished";
  if (failCount > 0) {
    mainBtn.style.backgroundColor = "#ffc453";
    mainBtn.style.color = "#202223";
  } else {
    mainBtn.style.backgroundColor = "#008060";
  }
};


// ==========================================
// 4. UI Injection
// ==========================================
const injectUI = () => {
  if (document.getElementById('sts-floating-btn')) return;

  const btn = document.createElement('button');
  btn.id = 'sts-floating-btn';
  btn.innerText = 'Theme Sync';
  document.body.appendChild(btn);

  const drawer = document.createElement('div');
  drawer.id = 'sts-drawer';
  drawer.innerHTML = `
    <div id="sts-drawer-header">
      <h2>Theme Backup & Sync</h2>
      <button id="sts-close-btn">&times;</button>
    </div>
    <div id="sts-drawer-content">
      <label style="display:block; margin-bottom: 4px; font-weight: 600;">Live Theme (Source)</label>
      <select id="sts-live-theme" class="sts-select"></select>
      
      <label style="display:block; margin-bottom: 4px; font-weight: 600;">Target Theme (Destination)</label>
      <select id="sts-target-theme" class="sts-select"></select>

      <button id="sts-compare-btn" class="sts-btn">Compare Themes</button>

      <div id="sts-results"></div>
    </div>
  `;
  document.body.appendChild(drawer);

  btn.addEventListener('click', () => {
    drawer.classList.add('open');
    loadThemes(); 
  });

  document.getElementById('sts-close-btn').addEventListener('click', () => {
    drawer.classList.remove('open');
  });

  document.getElementById('sts-compare-btn').addEventListener('click', compareThemes);
};

injectUI();