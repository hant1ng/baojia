/* 报价单生成器 - 核心逻辑（纯前端，数据保存在浏览器本地） */
(function () {
  'use strict';

  var STORAGE_KEY = 'quotation_app_state_v1';
  var DEFAULTS_KEY = 'quotation_app_defaults_v2';
  /* 默认公章读取策略：
     - 线上部署（http/https，如 GitHub Pages / Cloudflare Pages）直接读取 assets/seal.png。
       同源图片不会污染 canvas，替换该文件并重新部署即可全局生效。
     - 本地双击打开（file://）时外链图片会污染 canvas，导致“直接下载 PDF”失败，
       因此回退到 assets/seal.b64.js 内嵌的 base64 图片。 */
  var DEFAULT_SEAL = (location.protocol === 'file:' && typeof window.DEFAULT_SEAL_DATAURL === 'string' && window.DEFAULT_SEAL_DATAURL)
    ? window.DEFAULT_SEAL_DATAURL
    : 'assets/seal.png';
  var CN_DIGITS = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖'];
  var CN_UNITS = ['', '拾', '佰', '仟'];
  var CN_GROUPS = ['', '万', '亿', '兆'];
  var ALL_PASTE_FIELDS = ['custNo', 'name', 'model', 'unit', 'qty', 'price', 'delivery', 'remark'];

  var state;
  var zoomLevel = 1;
  var saveTimer = null;
  var saveFailed = false;
  var previewRaf = 0;
  var toastTimer = null;

  /* ---------- 工具 ---------- */
  function uid() {
    return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }
  function emptyItem() {
    return { name: '', model: '', custNo: '', unit: '', qty: '', price: '', delivery: '', remark: '' };
  }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(n) {
    var v = Number(n) || 0;
    return '¥' + v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  // 单价显示：至少 2 位、最多 4 位小数，避免 0.125 在报价单上被显示成 0.13（而金额仍按 0.125 计算）
  function fmtPrice(v) {
    if (v === '' || v == null) return '';
    var n = Number(v);
    if (!isFinite(n)) return String(v);
    return n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  }
  // 四舍五入到分；加极小偏移以避免 1.005 → 1.00 这类浮点误差
  function round2(n) {
    var v = Number(n) || 0;
    return Math.round((v + (v < 0 ? -1e-9 : 1e-9)) * 100) / 100;
  }
  // 单行金额：数量 × 单价，按行取整到分，保证“明细合计 = 不含税金额”
  function lineAmount(r) {
    return round2((Number(r.qty) || 0) * (Number(r.price) || 0));
  }
  // 去掉值前后的空白（含半角/全角空格、制表符、换行），避免页脚"地址："后出现多余空格
  function trimVal(v) {
    return String(v == null ? '' : v).replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
  }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function todayISO() {
    var d = new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  function addDaysISO(days) {
    var d = new Date();
    d.setDate(d.getDate() + days);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  /* 报价单号：年月日时分秒，如 20261116204430 */
  function stampNo() {
    var d = new Date();
    return '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
      pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  }
  function fmtDate(iso) {
    if (!iso) return '____年__月__日';
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    return m ? m[1] + '年' + m[2] + '月' + m[3] + '日' : iso;
  }
  function toast(msg) {
    var el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }
  function flashSaved() {
    var el = document.getElementById('save-status');
    el.textContent = '✓ 已自动保存';
    el.classList.add('flash');
    setTimeout(function () { el.classList.remove('flash'); }, 1000);
  }

  /* 人民币大写 */
  function intToChinese(n) {
    n = Math.floor(Math.abs(Number(n) || 0));
    if (n === 0) return '';
    var s = String(n), groups = [];
    while (s.length) { groups.unshift(s.slice(-4)); s = s.slice(0, -4); }
    var result = '', zero = false;
    for (var gi = 0; gi < groups.length; gi++) {
      var g = groups[gi];
      var bu = CN_GROUPS[groups.length - 1 - gi] || '';
      var gs = '';
      for (var i = 0; i < g.length; i++) {
        var d = Number(g[i]);
        var pos = g.length - 1 - i;
        if (d === 0) {
          if (gs !== '' || result !== '') zero = true;
        } else {
          if (zero) { gs += '零'; zero = false; }
          gs += CN_DIGITS[d] + CN_UNITS[pos];
        }
      }
      if (gs !== '') { result += gs + bu; zero = false; }
    }
    return result;
  }
  function toChineseAmount(value) {
    var cents = Math.round((Number(value) || 0) * 100);
    if (cents === 0) return '零元整';
    var neg = cents < 0;
    cents = Math.abs(cents);
    var yuan = Math.floor(cents / 100);
    var jiao = Math.floor((cents % 100) / 10);
    var fen = cents % 10;
    var out = yuan > 0 ? intToChinese(yuan) + '元' : '零元';
    if (jiao > 0) out += CN_DIGITS[jiao] + '角';
    else if (fen > 0 && yuan > 0) out += '零';
    if (fen > 0) out += CN_DIGITS[fen] + '分';
    else out += '整';
    return (neg ? '负' : '') + out;
  }

  /* ---------- 状态与存储 ---------- */
  var DEFAULT_DEFAULTS = {
    company: '昆山日不落自动化设备有限公司',
    address: '昆山市玉山镇五联路698号5号房',
    contact: '韩娟',
    phone: '18915758302',
    bank: '昆山农村商业银行股份有限公司玉山支行',
    account: '3052249012014000003622',
    tax: '91320583MA203C069G',
    website: 'https://www.ribloxen.com',
    email: 'han.juan@ribloxen.com',
    remark: '1. 本报价自报价日起以商品特性不同天数内有效，逾期价格需重新确认。\n2. 质量按国标/行标/双方确认样品执行；货到三日内提出异议，逾期视为验收合格。\n3. 非耗材类产品质保期6个月，人为损坏除外。\n4. 本报价经双方盖章或确认订单后生效或贵公司下正式订单给我司。', 
    taxRate: '13', 
    validDays: '1'
  };
  function loadDefaults() {
    var d = Object.assign({}, DEFAULT_DEFAULTS);
    try {
      var raw = localStorage.getItem(DEFAULTS_KEY);
      if (raw) {
        var p = JSON.parse(raw);
        if (p && typeof p === 'object') Object.keys(d).forEach(function (k) {
          if (p[k] != null) d[k] = p[k];
        });
      }
    } catch (e) { console.warn('读取默认值失败', e); }
    return d;
  }
  function saveDefaults(d) {
    try { localStorage.setItem(DEFAULTS_KEY, JSON.stringify(d)); return true; }
    catch (e) { return false; }
  }
  function emptyState() {
    var def = loadDefaults();
    var days = Number(def.validDays);
    if (!isFinite(days)) days = 1;
    // 必须让 activeCustomerId 指向这个初始客户，否则 ensureCustomer() 会再额外新建一个空客户，
    // 导致首次打开 / 点“清空”后下拉框里出现两个“（未命名客户）”。
    var firstCustomer = { id: uid(), name: '', address: '', contact: '', phone: '' };
    return {
      seller: {
        company: def.company || '', address: def.address || '', contact: def.contact || '',
        phone: def.phone || '', bank: def.bank || '', account: def.account || '',
        tax: def.tax || '', website: def.website || '', email: def.email || ''
      },
      customers: [firstCustomer],
      activeCustomerId: firstCustomer.id,
      doc: {
        no: stampNo(),
        date: todayISO(),
        validUntil: addDaysISO(days),
        taxRate: def.taxRate != null && def.taxRate !== '' ? String(def.taxRate) : '0',
        remark: def.remark || ''
      },
      items: [emptyItem()],
      sealData: '',
      logoData: '',
      logoWidth: 40,
      logoHeight: 16,
      logoTrimmed: false,
      showDelivery: false,
      deliveryTouched: false,
      sellerFilled: true
    };
  }
  function sampleState() {
    var s = emptyState();
    s.seller = {
      company: '示例科技有限公司',
      address: '广东省深圳市南山区科技园南路 88 号',
      contact: '王经理',
      phone: '0755-8888 6666',
      bank: '中国银行深圳科技园支行',
      account: '1234 5678 9012 345',
      tax: '91440300MA5XXXXXX',
      website: 'www.example.com',
      email: 'sales@example.com'
    };
    s.customers = [{
      id: uid(),
      name: '远方贸易集团有限公司',
      address: '上海市浦东新区世纪大道 100 号',
      contact: '李经理',
      phone: '021-6666 8888'
    }];
    s.activeCustomerId = s.customers[0].id;
    s.doc = {
      no: 'BJ' + todayISO().replace(/-/g, '') + '001',
      date: todayISO(),
      validUntil: addDaysISO(30),
      taxRate: '13',
      remark: '1. 本报价单有效期 30 天，逾期价格需重新确认。\n2. 付款方式：合同签订后 30 日内付清全款。\n3. 交货地点：需方指定地点；运费由供方承担。\n4. 本报价单经双方盖章确认后生效。'
    };
    s.items = [
      { name: '工业交换机', model: 'S5720-28P', custNo: 'CUS-1001', unit: '台', qty: '10', price: '2350', delivery: '15天', remark: '含税含运费' },
      { name: '光纤模块', model: 'SFP-GE-LX', custNo: 'CUS-1002', unit: '只', qty: '20', price: '180', delivery: '7天', remark: '' },
      { name: '安装调试服务', model: '现场实施', custNo: 'SVC-007', unit: '项', qty: '1', price: '2800', delivery: '另行约定', remark: '含现场培训' }
    ];
    return s;
  }
  function loadState() {
    var base = emptyState();
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return base;
      var p = JSON.parse(raw);
      if (p && typeof p === 'object') {
        // 老数据迁移：此前未标记 sellerFilled 的存档，仅用其中非空的字段覆盖新默认值，
        // 这样旧存档不会被清空值盖掉新默认公司信息，也不会丢掉用户已经填过的内容。
        base.sellerFilled = p.sellerFilled === true;
        if (!base.sellerFilled) {
          var oldSeller = p.seller || {};
          Object.keys(base.seller).forEach(function (k) {
            if (String(oldSeller[k] || '').trim()) base.seller[k] = oldSeller[k];
          });
          base.sellerFilled = true;
        } else {
          base.seller = Object.assign(base.seller, p.seller || {});
        }
        base.doc = Object.assign(base.doc, p.doc || {});
        if (Array.isArray(p.customers) && p.customers.length) base.customers = p.customers;
        if (Array.isArray(p.items) && p.items.length) {
          base.items = p.items.map(function (r) {
            var item = emptyItem();
            Object.keys(item).forEach(function (k) { item[k] = r[k] == null ? '' : r[k]; });
            return item;
          });
        }
        base.sealData = typeof p.sealData === 'string' ? p.sealData : '';
        base.logoData = typeof p.logoData === 'string' ? p.logoData : '';
        base.logoWidth = Number(p.logoWidth) || 40;
        base.logoHeight = Number(p.logoHeight) || 16;
        base.logoTrimmed = !!p.logoTrimmed;
        // 老数据没有 deliveryTouched：说明用户从未主动设置过交期开关，一律套用新默认（不勾选）
        base.deliveryTouched = p.deliveryTouched === true;
        base.showDelivery = base.deliveryTouched ? (p.showDelivery === true) : false;
        if (!base.customers.some(function (c) { return c.id === p.activeCustomerId; })) {
          base.activeCustomerId = base.customers[0].id;
        } else {
          base.activeCustomerId = p.activeCustomerId;
        }
      }
    } catch (e) {
      console.warn('读取本地数据失败', e);
    }
    return base;
  }
  function saveState(silent) {
    var el = document.getElementById('save-status');
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      if (saveFailed) { saveFailed = false; el.textContent = '自动保存已开启'; }
      if (!silent) flashSaved();
    } catch (e) {
      // 自动保存（silent）失败也要提醒一次，否则图片过大超出配额时用户会在毫无察觉下丢数据
      el.textContent = '⚠ 未能保存到本地';
      if (!silent || !saveFailed) {
        toast('无法保存到浏览器本地（可能图片过大或浏览器禁用了存储），数据仅保留在本次会话');
      }
      saveFailed = true;
    }
  }
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () { saveTimer = null; saveState(true); }, 250);
  }
  // 预览重绘合并到下一帧：连续输入时只重建一次 DOM（预览里含 base64 的 Logo/公章，逐键重建很卡）
  function schedulePreview() {
    if (previewRaf) return;
    previewRaf = requestAnimationFrame(function () { previewRaf = 0; renderPreview(); });
  }
  function ensureCustomer() {
    var c = state.customers.find(function (x) { return x.id === state.activeCustomerId; });
    if (!c) {
      c = { id: uid(), name: '', address: '', contact: '', phone: '' };
      state.customers.push(c);
      state.activeCustomerId = c.id;
    }
    return c;
  }
  /* 固定客户：以 customers.js 为准，每次打开都合并进客户列表（置顶、带 ★，不受清缓存影响） */
  function applyPresets(s) {
    var list = Array.isArray(window.PRESET_CUSTOMERS) ? window.PRESET_CUSTOMERS : [];
    var presets = [];
    list.forEach(function (p, i) {
      if (!p || !String(p.name || '').trim()) return;
      presets.push({
        id: 'preset:' + (p.id || i),
        name: String(p.name),
        address: String(p.address || ''),
        contact: String(p.contact || ''),
        phone: String(p.phone || ''),
        preset: true
      });
    });
    // 旧的固定客户副本一律丢弃，换成文件里的最新内容（文件里删掉的客户也会随之消失）
    var rest = s.customers.filter(function (c) { return !c.preset; });
    s.customers = presets.concat(rest);
    if (!s.customers.length) s.customers.push({ id: uid(), name: '', address: '', contact: '', phone: '' });
    if (!s.customers.some(function (c) { return c.id === s.activeCustomerId; })) {
      s.activeCustomerId = s.customers[0].id;
    }
  }
  function customerLabel(c) {
    return (c.preset ? '★ ' : '') + (c.name || '（未命名客户）');
  }
  function pasteFields() {
    return state.showDelivery
      ? ALL_PASTE_FIELDS.slice()
      : ALL_PASTE_FIELDS.filter(function (f) { return f !== 'delivery'; });
  }
  function getBound(path) {
    var parts = path.split('.');
    var root = parts[0];
    var obj = root === 'seller' ? state.seller : root === 'doc' ? state.doc : root === 'cust' ? ensureCustomer() : state;
    return obj[parts[1]];
  }
  function setBound(path, value) {
    var parts = path.split('.');
    var root = parts[0];
    var obj = root === 'seller' ? state.seller : root === 'doc' ? state.doc : root === 'cust' ? ensureCustomer() : state;
    obj[parts[1]] = value;
    if (path === 'cust.name') {
      var opt = document.querySelector('#customer-select option[value="' + state.activeCustomerId + '"]');
      if (opt) opt.textContent = customerLabel(obj);
    }
  }

  /* ---------- 计算 ---------- */
  function computeTotals() {
    var subtotal = 0;
    state.items.forEach(function (r) { subtotal += lineAmount(r); });
    subtotal = round2(subtotal);
    var rate = Number(state.doc.taxRate) || 0;
    // 税额取整到分后再相加，页面上“不含税金额 + 税额 = 含税合计”始终对得上
    var tax = round2(subtotal * rate / 100);
    return { subtotal: subtotal, tax: tax, total: round2(subtotal + tax), rate: rate };
  }
  function updateTotalsUI(t) {
    document.getElementById('t-subtotal').textContent = money(t.subtotal);
    document.getElementById('t-tax').textContent = money(t.tax);
    document.getElementById('t-total').textContent = money(t.total);
    document.getElementById('t-upper').textContent = toChineseAmount(t.total);
  }

  /* ---------- 明细表 ---------- */
  function renderItems() {
    var body = document.getElementById('items-body');
    var editor = document.querySelector('.items-editor');
    if (editor) editor.classList.toggle('hide-delivery', !state.showDelivery);
    var hint = document.getElementById('paste-hint');
    if (hint) {
      var order = state.showDelivery
        ? '客户料号 → 品名 → 型号规格 → 单位 → 数量 → 单价 → <b>交期</b> → 备注'
        : '客户料号 → 品名 → 型号规格 → 单位 → 数量 → 单价 → 备注';
      hint.innerHTML = '支持从 Excel 整块粘贴：按 <b>' + order + '</b> 的顺序复制多行，点第 1 行第 1 格后按 Ctrl+V，即可一次填入多行（金额自动计算，不必复制）。';
    }
    body.innerHTML = state.items.map(function (r, i) {
      return '<tr data-i="' + i + '">' +
        '<td class="row-idx">' + (i + 1) + '</td>' +
        '<td class="c-custno" data-l="客户料号"><input type="text" data-f="custNo" value="' + esc(r.custNo) + '" placeholder="客户料号"></td>' +
        '<td class="c-name" data-l="品名"><input type="text" data-f="name" value="' + esc(r.name) + '" placeholder="品名"></td>' +
        '<td class="c-model" data-l="型号规格"><input type="text" data-f="model" value="' + esc(r.model) + '" placeholder="型号"></td>' +
        '<td class="c-unit" data-l="单位"><input type="text" data-f="unit" value="' + esc(r.unit) + '" placeholder="个"></td>' +
        '<td class="c-qty" data-l="数量"><input type="number" data-f="qty" value="' + esc(r.qty) + '" min="0" step="any" placeholder="0"></td>' +
        '<td class="c-price" data-l="单价 (¥)"><input type="number" data-f="price" value="' + esc(r.price) + '" min="0" step="any" placeholder="0.00"></td>' +
        '<td class="amt-cell" data-l="金额 (¥)">' + money(lineAmount(r)) + '</td>' +
        '<td class="delivery-col c-delivery" data-l="交期"><input type="text" data-f="delivery" value="' + esc(r.delivery) + '" placeholder="交期"></td>' +
        '<td class="c-remark" data-l="备注"><input type="text" data-f="remark" value="' + esc(r.remark) + '" placeholder="备注"></td>' +
        '<td class="c-op"><button type="button" class="row-del" title="删除此行">×</button></td>' +
        '</tr>';
    }).join('');
  }
  function bindItems() {
    var body = document.getElementById('items-body');
    body.addEventListener('input', function (e) {
      var input = e.target.closest('input[data-f]');
      if (!input) return;
      var tr = input.closest('tr');
      var i = Number(tr.getAttribute('data-i'));
      var f = input.getAttribute('data-f');
      var v = input.value;
      state.items[i][f] = (f === 'qty' || f === 'price') ? (v === '' ? '' : v) : v;
      if (f === 'qty' || f === 'price') {
        tr.querySelector('.amt-cell').textContent = money(lineAmount(state.items[i]));
      }
      var t = computeTotals();
      updateTotalsUI(t);
      schedulePreview();
      scheduleSave();
    });

    /* 回车跳到下一行的同一列（最后一行则新增一行），连续录入更快 */
    body.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
      var input = e.target.closest('input[data-f]');
      if (!input) return;
      e.preventDefault();
      var tr = input.closest('tr');
      var i = Number(tr.getAttribute('data-i'));
      var f = input.getAttribute('data-f');
      if (i === state.items.length - 1) {
        state.items.push(emptyItem());
        renderItems();
      }
      var next = body.querySelectorAll('tr')[i + 1];
      var target = next && next.querySelector('input[data-f="' + f + '"]');
      if (target) { target.focus(); if (target.select) target.select(); }
    });

    /* 整块粘贴：支持从 Excel 复制 N 列 × N 行，按字段顺序填入 */
    body.addEventListener('paste', function (e) {
      var cb = e.clipboardData || window.clipboardData;
      if (!cb) return;
      var text = cb.getData('text') || cb.getData('text/plain') || '';
      if (!text || !/[\t\r\n]/.test(text)) return; // 单值粘贴交给浏览器默认处理
      e.preventDefault();

      var fields = pasteFields();
      var lines = text.replace(/\r\n?/g, '\n').split('\n');
      var rowsData = lines.map(function (line) { return line.split('\t'); });
      while (rowsData.length && rowsData[rowsData.length - 1].every(function (c) { return !String(c).trim(); })) rowsData.pop();
      if (!rowsData.length) return;

      var input = e.target.closest('input[data-f]');
      var startRow = 0, startCol = 0;
      if (input) {
        var tr = input.closest('tr');
        startRow = Number(tr.getAttribute('data-i'));
        startCol = Math.max(0, fields.indexOf(input.getAttribute('data-f')));
      }

      rowsData.forEach(function (cols, r) {
        var idx = startRow + r;
        while (state.items.length <= idx) state.items.push(emptyItem());
        cols.forEach(function (raw, c) {
          var field = fields[startCol + c];
          if (!field) return;
          var v = String(raw).replace(/\u00a0/g, ' ').trim();
          if (field === 'qty' || field === 'price') v = v.replace(/[,¥￥\s]/g, '');
          state.items[idx][field] = v;
        });
      });

      renderItems();
      renderPreview();
      updateTotalsUI(computeTotals());
      saveState();
      toast('已粘贴 ' + rowsData.length + ' 行明细');

      var rows = body.querySelectorAll('tr');
      var first = rows[startRow];
      var focusField = fields[startCol] || 'name';
      var target = first && first.querySelector('input[data-f="' + focusField + '"]');
      if (target) target.focus();
    });

    body.addEventListener('click', function (e) {
      var btn = e.target.closest('.row-del');
      if (!btn) return;
      var tr = btn.closest('tr');
      var i = Number(tr.getAttribute('data-i'));
      state.items.splice(i, 1);
      if (!state.items.length) state.items.push(emptyItem());
      renderItems();
      renderPreview();
      saveState();
    });
    document.getElementById('btn-add-row').addEventListener('click', function () {
      state.items.push(emptyItem());
      renderItems();
      var rows = document.querySelectorAll('#items-body tr');
      var last = rows[rows.length - 1];
      if (last) last.querySelector('input[data-f="name"]').focus();
    });
  }

  /* ---------- 默认值设置 ---------- */
  function syncDefaultsUI() {
    var d = loadDefaults();
    document.querySelectorAll('[data-def]').forEach(function (el) {
      el.value = d[el.getAttribute('data-def')] != null ? d[el.getAttribute('data-def')] : '';
    });
  }
  function bindDefaults() {
    document.getElementById('btn-save-defaults').addEventListener('click', function () {
      var d = Object.assign({}, DEFAULT_DEFAULTS);
      document.querySelectorAll('[data-def]').forEach(function (el) {
        d[el.getAttribute('data-def')] = el.value;
      });
      var ok = saveDefaults(d);
      toast(ok ? '默认值已保存，点“清空”即可套用' : '保存失败：当前浏览器不允许本地存储');
    });
    document.getElementById('btn-clear-defaults').addEventListener('click', function () {
      if (!confirm('确定清除所有默认值？')) return;
      saveDefaults(Object.assign({}, DEFAULT_DEFAULTS));
      syncDefaultsUI();
      toast('默认值已清除');
    });
  }

  /* ---------- 交期列开关 ---------- */
  function bindDeliveryToggle() {
    var chk = document.getElementById('chk-delivery');
    if (!chk) return;
    chk.checked = state.showDelivery !== false;
    chk.addEventListener('change', function () {
      state.showDelivery = chk.checked;
      state.deliveryTouched = true;
      renderItems();
      renderPreview();
      saveState();
      toast(chk.checked ? '交期列已显示' : '交期列已隐藏（数据仍保留）');
    });
  }

  /* ---------- 客户 ---------- */
  function renderCustomerOptions() {
    var sel = document.getElementById('customer-select');
    sel.innerHTML = state.customers.map(function (c) {
      return '<option value="' + esc(c.id) + '">' + esc(customerLabel(c)) + '</option>';
    }).join('');
    sel.value = state.activeCustomerId;
  }
  function renderCustomerFields() {
    document.querySelectorAll('[data-bind^="cust."]').forEach(function (el) {
      el.value = getBound(el.getAttribute('data-bind')) || '';
    });
  }
  function bindCustomers() {
    var sel = document.getElementById('customer-select');
    sel.addEventListener('change', function () {
      state.activeCustomerId = sel.value;
      renderCustomerFields();
      renderPreview();
      saveState();
    });
    document.getElementById('btn-customer-new').addEventListener('click', function () {
      var c = { id: uid(), name: '', address: '', contact: '', phone: '' };
      state.customers.push(c);
      state.activeCustomerId = c.id;
      renderCustomerOptions();
      renderCustomerFields();
      renderPreview();
      saveState();
      var f = document.querySelector('[data-bind="cust.name"]');
      if (f) f.focus();
    });
    document.getElementById('btn-customer-save').addEventListener('click', function () {
      saveState();
      toast('客户信息已保存到本地');
    });
    document.getElementById('btn-customer-delete').addEventListener('click', function () {
      var c = ensureCustomer();
      if (c.preset) { toast('★ 固定客户来自 customers.js，请在该文件中删除'); return; }
      if (!confirm('确定删除客户「' + (c.name || '未命名客户') + '」？')) return;
      state.customers = state.customers.filter(function (x) { return x.id !== c.id; });
      if (!state.customers.length) state.customers.push({ id: uid(), name: '', address: '', contact: '', phone: '' });
      state.activeCustomerId = state.customers[0].id;
      renderCustomerOptions();
      renderCustomerFields();
      renderPreview();
      saveState();
      toast('客户已删除');
    });
  }

  /* ---------- 预览 ---------- */
  function renderPreview() {
    var page = document.getElementById('quote-page');
    var s = state.seller, d = state.doc, c = ensureCustomer();
    var t = computeTotals();
    var sealSrc = esc(state.sealData || DEFAULT_SEAL);

    var displayItems = state.items.filter(function (r) {
      return String(r.name || '').trim() || String(r.model || '').trim() || String(r.custNo || '').trim() ||
        String(r.delivery || '').trim() || String(r.remark || '').trim() || Number(r.qty) > 0 || Number(r.price) > 0;
    });
    if (!displayItems.length) displayItems = [{}];

    var rows = displayItems.map(function (r, i) {
      var amt = lineAmount(r);
      return '<tr>' +
        '<td>' + (i + 1) + '</td>' +
        '<td>' + esc(r.custNo) + '</td>' +
        '<td class="left">' + esc(r.name) + '</td>' +
        '<td class="left">' + esc(r.model) + '</td>' +
        '<td>' + esc(r.unit) + '</td>' +
        '<td>' + esc(r.qty) + '</td>' +
        '<td class="right">' + esc(fmtPrice(r.price)) + '</td>' +
        '<td class="right">' + money(amt).slice(1) + '</td>' +
        (state.showDelivery ? '<td>' + esc(r.delivery) + '</td>' : '') +
        '<td class="left">' + esc(r.remark) + '</td>' +
        '</tr>';
    }).join('');

    var taxText = t.rate ? t.rate + '%' : '—';

    // 外层 frame：打印时 @page 边距为 0（浏览器因此不再打印日期/网址/页码），
    // 靠 thead/tfoot 这两段会在每一页重复的空白来保留上下边距。屏幕上不起作用。
    page.innerHTML =
      '<table class="print-frame"><thead><tr><td><div class="pf-gap"></div></td></tr></thead>' +
      '<tfoot><tr><td><div class="pf-gap"></div></td></tr></tfoot>' +
      '<tbody><tr><td>' +
      '<div class="quote-header">' +
        '<div class="quote-brand">' +
          (state.logoData ? '<img class="quote-logo" src="' + esc(state.logoData) + '" alt="Logo" style="width:' + Number(state.logoWidth) + 'mm;max-height:' + Number(state.logoHeight) + 'mm;">' : '') +
          '<div class="quote-brand-text"><div class="quote-company">' + esc(s.company || '公司名称') + '</div>' +
          '<div class="quote-company-sub">' + esc(s.address || '') + '</div></div>' +
        '</div>' +
        '<div class="quote-doc-title"><div class="cn">报价单</div><div class="en">QUOTATION</div></div>' +
      '</div>' +

      '<div class="quote-meta">' +
        '<span>单号：<b>' + esc(d.no || '—') + '</b></span>' +
        '<span>报价日期：<b>' + fmtDate(d.date) + '</b></span>' +
        '<span>有效期至：<b>' + fmtDate(d.validUntil) + '</b></span>' +
        '<span>税率：<b>' + esc(taxText) + '</b></span>' +
      '</div>' +

      '<div class="section-title">客户信息</div>' +
      '<table class="info-table"><tbody>' +
        '<tr><td class="lbl">客户名称</td><td class="val">' + esc(c.name) + '</td>' +
            '<td class="lbl2">联系人</td><td class="val2">' + esc(c.contact) + '</td></tr>' +
        '<tr><td class="lbl">客户地址</td><td class="val" colspan="3">' + esc(c.address) + '</td></tr>' +
        '<tr><td class="lbl">联系电话</td><td class="val">' + esc(c.phone) + '</td>' +
            '<td class="lbl2">报价单号</td><td class="val2">' + esc(d.no || '—') + '</td></tr>' +
      '</tbody></table>' +

      '<div class="section-title">产品报价明细</div>' +
      '<table class="quote-table"><colgroup>' +
        '<col class="c-idx"><col class="c-custno"><col class="c-name"><col class="c-model">' +
        '<col class="c-unit"><col class="c-qty"><col class="c-price"><col class="c-amt">' +
        (state.showDelivery ? '<col class="c-delivery">' : '') + '<col class="c-remark">' +
      '</colgroup>' +
      '<thead><tr><th>序号</th><th>客户料号</th><th>品名</th><th>型号规格</th><th>单位</th><th>数量</th><th>单价(¥)</th><th>金额(¥)</th>' +
        (state.showDelivery ? '<th>交期</th>' : '') + '<th>备注</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table>' +

      '<table class="summary-table"><tbody>' +
        '<tr><td class="slbl">不含税金额</td><td class="sval">' + money(t.subtotal).slice(1) + '</td>' +
            '<td class="slbl">税额</td><td class="sval">' + money(t.tax).slice(1) + '</td></tr>' +
        '<tr><td class="slbl grand-label">含税合计</td>' +
            '<td class="sval grand-value" colspan="3">' + money(t.total) + '</td></tr>' +
        '<tr class="upper-row"><td class="slbl">大写金额</td>' +
            '<td class="sval" colspan="3">' + toChineseAmount(t.total) + '</td></tr>' +
      '</tbody></table>' +

      '<div class="remark-box"><div class="remark-title">备注与条款</div>' +
      '<div class="remark-body">' + esc(d.remark || '') + '</div></div>' +

      '<div class="sig-row">' +
        '<div class="sig-cell">' +
          '<div class="sig-line">报价单位（盖章）：</div>' +
          '<div class="sig-sub">单位名称：' + esc(s.company) + '<br>联系人：' + esc(s.contact) + '<br>日　期：' + fmtDate(d.date) + '</div>' +
          '<img class="seal-stamp" src="' + sealSrc + '" alt="公章">' +
        '</div>' +
        '<div class="sig-cell">' +
          '<div class="sig-line">客户确认（盖章）：</div>' +
          '<div class="sig-sub">客户名称：' + esc(c.name) + '<br>联系人：' + esc(c.contact) + '<br>日　期：____年__月__日</div>' +
        '</div>' +
      '</div>' +

      '<div class="page-footer">' +
        '<div>地址：' + esc(trimVal(s.address)) +
          (trimVal(s.website) ? '　网址：' + esc(trimVal(s.website)) : '') + '<br>电话：' + esc(trimVal(s.phone)) +
          (trimVal(s.email) ? '　邮箱：' + esc(trimVal(s.email)) : '') + '</div>' +
        '<div>开户行：' + esc(trimVal(s.bank)) +
          (trimVal(s.tax) ? '　税号：' + esc(trimVal(s.tax)) : '') + '<br>账号：' + esc(trimVal(s.account)) + '</div>' +
      '</div>' +
      '</td></tr></tbody></table>';

    updateTotalsUI(t);
  }

  /* ---------- 缩放 ---------- */
  function applyZoom() {
    document.getElementById('quote-page').style.zoom = zoomLevel;
    document.getElementById('zoom-label').textContent = Math.round(zoomLevel * 100) + '%';
  }
  function fitZoom() {
    var stage = document.getElementById('preview-stage');
    var a4px = 297 * 96 / 25.4;
    var avail = stage.clientWidth - 56;
    zoomLevel = Math.max(0.3, Math.min(1, avail / a4px));
    applyZoom();
  }

  /* ---------- 公章 ---------- */
  function bindSeal() {
    var fileInput = document.getElementById('seal-file');
    var thumb = document.getElementById('seal-thumb');
    fileInput.addEventListener('change', function () {
      var f = fileInput.files && fileInput.files[0];
      if (!f) return;
      if (!/^image\//.test(f.type)) { toast('请选择 PNG 图片文件'); return; }
      var reader = new FileReader();
      reader.onload = function (ev) {
        shrinkImage(ev.target.result, 800, function (small) {
          state.sealData = small;
          thumb.src = state.sealData;
          renderPreview();
          saveState();
          toast('公章已更新（已保存到本地）');
        });
      };
      reader.readAsDataURL(f);
    });
    document.getElementById('btn-seal-reset').addEventListener('click', function () {
      state.sealData = '';
      thumb.src = DEFAULT_SEAL;
      fileInput.value = '';
      renderPreview();
      saveState();
      toast('已恢复默认公章');
    });
  }

  /* ---------- 公司 Logo ---------- */
  function updateLogoUI() {
    var thumb = document.getElementById('logo-thumb');
    var placeholder = document.getElementById('logo-placeholder');
    if (!thumb || !placeholder) return;
    if (state.logoData) {
      thumb.src = state.logoData;
      thumb.style.display = 'block';
      placeholder.style.display = 'none';
    } else {
      thumb.removeAttribute('src');
      thumb.style.display = 'none';
      placeholder.style.display = 'flex';
    }
    var w = document.getElementById('logo-width');
    var h = document.getElementById('logo-height');
    if (w) { w.value = state.logoWidth; document.getElementById('logo-width-val').textContent = state.logoWidth + 'mm'; }
    if (h) { h.value = state.logoHeight; document.getElementById('logo-height-val').textContent = state.logoHeight + 'mm'; }
  }
  function readImage(file, cb) {
    if (!file) return;
    if (!/^image\//.test(file.type)) { toast('请选择图片文件'); return; }
    var reader = new FileReader();
    reader.onload = function (ev) { cb(ev.target.result); };
    reader.readAsDataURL(file);
  }
  /* 超大图片等比缩小（保留透明通道）：避免 base64 撑爆 localStorage 配额，也减轻每次重绘的负担 */
  function shrinkImage(dataUrl, maxDim, cb) {
    var img = new Image();
    img.onload = function () {
      var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
      var scale = Math.min(1, maxDim / Math.max(w, h));
      if (!(scale < 1)) { cb(dataUrl); return; }
      try {
        var c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(w * scale));
        c.height = Math.max(1, Math.round(h * scale));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        cb(c.toDataURL('image/png'));
      } catch (e) {
        console.warn('缩小图片失败', e);
        cb(dataUrl);
      }
    };
    img.onerror = function () { cb(dataUrl); };
    img.src = dataUrl;
  }
  /* 自动裁掉图片四周的纯白/透明边，避免 logo 被大片留白“缩小” */
  function trimLogo(dataUrl, cb) {
    var img = new Image();
    img.onload = function () {
      try {
        var c = document.createElement('canvas');
        c.width = img.naturalWidth || img.width;
        c.height = img.naturalHeight || img.height;
        var ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        var data = ctx.getImageData(0, 0, c.width, c.height).data;
        var minX = c.width, minY = c.height, maxX = -1, maxY = -1;
        for (var y = 0; y < c.height; y++) {
          for (var x = 0; x < c.width; x++) {
            var i = (y * c.width + x) * 4;
            var a = data[i + 3], r = data[i], g = data[i + 1], b = data[i + 2];
            var blank = a < 24 || (r > 246 && g > 246 && b > 246);
            if (!blank) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        if (maxX < 0) { cb(dataUrl); return; }
        var pad = 2;
        minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad);
        maxX = Math.min(c.width - 1, maxX + pad); maxY = Math.min(c.height - 1, maxY + pad);
        var tw = maxX - minX + 1, th = maxY - minY + 1;
        var out = document.createElement('canvas');
        out.width = tw; out.height = th;
        out.getContext('2d').drawImage(c, minX, minY, tw, th, 0, 0, tw, th);
        cb(out.toDataURL('image/png'));
      } catch (e) {
        console.warn('裁剪 Logo 失败', e);
        cb(dataUrl);
      }
    };
    img.onerror = function () { cb(dataUrl); };
    img.src = dataUrl;
  }
  function bindLogo() {
    var fileInput = document.getElementById('logo-file');
    fileInput.addEventListener('change', function () {
      var f = fileInput.files && fileInput.files[0];
      readImage(f, function (dataUrl) {
        shrinkImage(dataUrl, 1200, function (small) {
          trimLogo(small, function (cropped) {
            state.logoData = cropped;
            state.logoTrimmed = true;
            updateLogoUI();
            renderPreview();
            saveState();
            toast('Logo 已更新，四周白边已自动去除');
          });
        });
      });
    });
    document.getElementById('btn-logo-trim').addEventListener('click', function () {
      if (!state.logoData) { toast('请先上传 Logo'); return; }
      trimLogo(state.logoData, function (cropped) {
        state.logoData = cropped;
        state.logoTrimmed = true;
        updateLogoUI();
        renderPreview();
        saveState();
        toast('已去除 Logo 白边');
      });
    });
    document.getElementById('logo-width').addEventListener('input', function () {
      state.logoWidth = Number(this.value);
      document.getElementById('logo-width-val').textContent = state.logoWidth + 'mm';
      schedulePreview();
      scheduleSave();
    });
    document.getElementById('logo-height').addEventListener('input', function () {
      state.logoHeight = Number(this.value);
      document.getElementById('logo-height-val').textContent = state.logoHeight + 'mm';
      schedulePreview();
      scheduleSave();
    });
    document.getElementById('btn-logo-reset').addEventListener('click', function () {
      state.logoData = '';
      fileInput.value = '';
      updateLogoUI();
      renderPreview();
      saveState();
      toast('已移除 Logo，报价单将不显示');
    });
  }

  /* ---------- PDF 导出 ---------- */
  function safeFileName(name) {
    return String(name || '报价单').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 60);
  }
  function printQuotation() {
    renderPreview(); // 先同步刷新，避免有尚未合并的待绘制内容
    // 浏览器“另存为 PDF”默认用页面标题当文件名，临时改成“报价单_客户_单号”，打印结束后还原
    var oldTitle = document.title;
    var restore = function () {
      document.title = oldTitle;
      window.removeEventListener('afterprint', restore);
    };
    document.title = safeFileName('报价单_' + (ensureCustomer().name || '客户') + '_' + (state.doc.no || '未编号'));
    window.addEventListener('afterprint', restore);
    window.print();
  }

  /* ---------- 初始化 ---------- */
  function bindAll() {
    document.querySelectorAll('[data-bind]').forEach(function (el) {
      var path = el.getAttribute('data-bind');
      el.value = getBound(path) || '';
      el.addEventListener('input', function () {
        setBound(path, el.value);
        schedulePreview();
        scheduleSave();
      });
    });
    bindItems();
    bindCustomers();
    bindSeal();
    bindLogo();
    bindDefaults();
    bindDeliveryToggle();

    document.getElementById('btn-print').addEventListener('click', printQuotation);
    document.getElementById('btn-sample').addEventListener('click', function () {
      if (!confirm('载入示例数据将覆盖当前内容，确定继续？')) return;
      state = sampleState();
      applyPresets(state);
      syncAll();
      saveState();
      toast('示例数据已载入');
    });
    document.getElementById('btn-clear').addEventListener('click', function () {
      if (!confirm('确定清空全部数据？此操作不可恢复。')) return;
      state = emptyState();
      applyPresets(state);
      syncAll();
      saveState();
      toast('已清空');
    });

    document.getElementById('zoom-in').addEventListener('click', function () {
      zoomLevel = Math.min(1.6, zoomLevel + 0.1); applyZoom();
    });
    document.getElementById('zoom-out').addEventListener('click', function () {
      zoomLevel = Math.max(0.3, zoomLevel - 0.1); applyZoom();
    });
    document.getElementById('zoom-fit').addEventListener('click', fitZoom);
    window.addEventListener('resize', fitZoom);
    // 关闭/切走页面时立即落盘，避免 250ms 防抖窗口内的最后一次输入丢失
    function flushSave() {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; saveState(true); }
    }
    window.addEventListener('pagehide', flushSave);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') flushSave();
    });
  }
  function syncAll() {
    document.querySelectorAll('[data-bind]').forEach(function (el) {
      el.value = getBound(el.getAttribute('data-bind')) || '';
    });
    document.getElementById('seal-thumb').src = state.sealData || DEFAULT_SEAL;
    updateLogoUI();
    syncDefaultsUI();
    var chk = document.getElementById('chk-delivery');
    if (chk) chk.checked = state.showDelivery !== false;
    renderCustomerOptions();
    renderCustomerFields();
    renderItems();
    renderPreview();
  }

  /* 折叠卡片：记住每个卡片的展开/收起状态（默认收起） */
  function bindFolds() {
    var KEY = 'quotation_app_folds_v1', saved = {};
    try { saved = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { saved = {}; }
    document.querySelectorAll('details.fold').forEach(function (d) {
      var id = d.getAttribute('data-fold');
      d.open = saved[id] === true;
      d.addEventListener('toggle', function () {
        saved[id] = d.open;
        try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch (e) {}
      });
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    bindFolds();
    state = loadState();
    applyPresets(state);
    bindAll();
    syncAll();
    applyZoom();
    fitZoom();
    // 旧数据里未处理过白边的 Logo，打开时自动裁一次
    if (state.logoData && !state.logoTrimmed) {
      trimLogo(state.logoData, function (cropped) {
        state.logoData = cropped;
        state.logoTrimmed = true;
        updateLogoUI();
        renderPreview();
        saveState(true);
      });
    }
  });
})();
