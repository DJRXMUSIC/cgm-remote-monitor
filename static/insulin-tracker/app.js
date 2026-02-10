/* ============================================================
   Insulin Tracker PWA — Main Application
   ============================================================ */

(function () {
  'use strict';

  // ── Storage Keys ──────────────────────────────────────────
  const KEYS = {
    glucose: 'insulin_tracker_glucose',
    insulin: 'insulin_tracker_insulin',
    settings: 'insulin_tracker_settings',
    installDismissed: 'insulin_tracker_install_dismissed',
  };

  // ── Default Settings ──────────────────────────────────────
  const DEFAULT_SETTINGS = {
    durationOfInsulinAction: 300, // minutes (5 hours)
    insulinPeakTime: 75,          // minutes
    targetRangeLow: 70,           // mg/dL
    targetRangeHigh: 160,         // mg/dL
    graphDisplayLow: 50,          // mg/dL
    graphDisplayHigh: 350,        // mg/dL
  };

  // ── State ─────────────────────────────────────────────────
  let glucoseReadings = [];
  let insulinDoses = [];
  let settings = { ...DEFAULT_SETTINGS };
  let chart = null;
  let iobUpdateInterval = null;

  // ── Helpers ───────────────────────────────────────────────
  function uuid() {
    return crypto.randomUUID ? crypto.randomUUID() : (
      'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        var r = Math.random() * 16 | 0;
        return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
      })
    );
  }

  function toLocalISOString(date) {
    var off = date.getTimezoneOffset();
    var d = new Date(date.getTime() - off * 60000);
    return d.toISOString().slice(0, 16);
  }

  function formatTime12(date) {
    var h = date.getHours();
    var m = date.getMinutes();
    var ampm = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return h + ':' + (m < 10 ? '0' : '') + m + ' ' + ampm;
  }

  // ── Persistence ───────────────────────────────────────────
  function loadData() {
    try {
      var g = localStorage.getItem(KEYS.glucose);
      glucoseReadings = g ? JSON.parse(g) : [];
    } catch (e) { glucoseReadings = []; }
    try {
      var i = localStorage.getItem(KEYS.insulin);
      insulinDoses = i ? JSON.parse(i) : [];
    } catch (e) { insulinDoses = []; }
    try {
      var s = localStorage.getItem(KEYS.settings);
      if (s) settings = Object.assign({}, DEFAULT_SETTINGS, JSON.parse(s));
    } catch (e) { settings = { ...DEFAULT_SETTINGS }; }
  }

  function saveGlucose() {
    localStorage.setItem(KEYS.glucose, JSON.stringify(glucoseReadings));
  }

  function saveInsulin() {
    localStorage.setItem(KEYS.insulin, JSON.stringify(insulinDoses));
  }

  function saveSettings() {
    localStorage.setItem(KEYS.settings, JSON.stringify(settings));
  }

  // ── IOB Calculation (OpenAPS exponential model) ───────────
  function insulinActivityAtTime(t, dia, peak) {
    // t in minutes since dose, dia in minutes, peak in minutes
    if (t <= 0 || t >= dia) return 0;
    var tau = peak * (1 - peak / dia) / (1 - 2 * peak / dia);
    var a = 2 * tau / dia;
    var S = 1 / (1 - a + (1 + a) * Math.exp(-dia / tau));
    return (S / (tau * tau)) * t * (1 - t / dia) * Math.exp(-t / tau);
  }

  function cumulativeActivity(t, dia, peak) {
    // Numerical integration of activity from 0 to t using Simpson's rule
    if (t <= 0) return 0;
    if (t >= dia) return 1;
    var n = 200; // even number of intervals
    var h = t / n;
    var sum = insulinActivityAtTime(0, dia, peak) + insulinActivityAtTime(t, dia, peak);
    for (var i = 1; i < n; i++) {
      var coeff = (i % 2 === 0) ? 2 : 4;
      sum += coeff * insulinActivityAtTime(i * h, dia, peak);
    }
    return (h / 3) * sum;
  }

  function calculateIOBForDose(dose, atTime) {
    var elapsed = (atTime - new Date(dose.timestamp).getTime()) / 60000; // minutes
    if (elapsed <= 0) return dose.units;
    if (elapsed >= settings.durationOfInsulinAction) return 0;
    var absorbed = cumulativeActivity(elapsed, settings.durationOfInsulinAction, settings.insulinPeakTime);
    return dose.units * (1 - absorbed);
  }

  function calculateTotalIOB(atTime) {
    if (!atTime) atTime = Date.now();
    var total = 0;
    for (var i = 0; i < insulinDoses.length; i++) {
      total += calculateIOBForDose(insulinDoses[i], atTime);
    }
    return total;
  }

  // ── IOB Curve Data (for graph projection) ─────────────────
  function generateIOBCurve(now) {
    var points = [];
    var futureMinutes = 180; // 3 hours
    var step = 5; // every 5 minutes
    for (var m = 0; m <= futureMinutes; m += step) {
      var t = now + m * 60000;
      points.push({ x: t, y: calculateTotalIOB(t) });
    }
    return points;
  }

  // ── Update IOB Display ────────────────────────────────────
  function updateIOBDisplay() {
    var iob = calculateTotalIOB(Date.now());
    document.getElementById('iob-value').textContent = iob.toFixed(1);
  }

  function updateLastUpdate() {
    var el = document.getElementById('last-update');
    var latest = 0;
    for (var i = 0; i < glucoseReadings.length; i++) {
      var t = new Date(glucoseReadings[i].timestamp).getTime();
      if (t > latest) latest = t;
    }
    if (latest > 0) {
      el.textContent = 'Last: ' + formatTime12(new Date(latest));
    } else {
      el.textContent = 'No data';
    }
  }

  // ── Chart ─────────────────────────────────────────────────
  function buildChart() {
    var ctx = document.getElementById('main-chart').getContext('2d');
    var now = Date.now();
    var windowStart = now - 3 * 3600000; // 3 hours ago
    var windowEnd = now + 3 * 3600000;   // 3 hours future

    // Filter glucose data within window
    var glucoseData = glucoseReadings
      .filter(function (r) {
        var t = new Date(r.timestamp).getTime();
        return t >= windowStart && t <= windowEnd;
      })
      .map(function (r) { return { x: new Date(r.timestamp).getTime(), y: r.value }; })
      .sort(function (a, b) { return a.x - b.x; });

    // Insulin markers within window
    var insulinData = insulinDoses
      .filter(function (d) {
        var t = new Date(d.timestamp).getTime();
        return t >= windowStart && t <= windowEnd;
      })
      .map(function (d) { return { x: new Date(d.timestamp).getTime(), y: d.units, label: d.units + 'u @ ' + formatTime12(new Date(d.timestamp)) }; })
      .sort(function (a, b) { return a.x - b.x; });

    // IOB curve
    var iobCurve = generateIOBCurve(now);

    // Max IOB for right Y-axis scale
    var maxIOB = 10;
    for (var i = 0; i < iobCurve.length; i++) {
      if (iobCurve[i].y > maxIOB) maxIOB = iobCurve[i].y;
    }
    maxIOB = Math.ceil(maxIOB + 1);

    // Target range band (annotation via plugin)
    var targetPlugin = {
      id: 'targetRange',
      beforeDraw: function (chart) {
        var yScale = chart.scales.y;
        var ctx = chart.ctx;
        var lowPixel = yScale.getPixelForValue(settings.targetRangeLow);
        var highPixel = yScale.getPixelForValue(settings.targetRangeHigh);
        ctx.save();
        ctx.fillStyle = 'rgba(34, 197, 94, 0.15)';
        ctx.fillRect(chart.chartArea.left, highPixel, chart.chartArea.right - chart.chartArea.left, lowPixel - highPixel);
        ctx.restore();
      }
    };

    // Current time line plugin
    var nowLinePlugin = {
      id: 'nowLine',
      afterDraw: function (chart) {
        var xScale = chart.scales.x;
        var xPixel = xScale.getPixelForValue(now);
        if (xPixel < chart.chartArea.left || xPixel > chart.chartArea.right) return;
        var ctx = chart.ctx;
        ctx.save();
        ctx.strokeStyle = 'rgba(255,255,255,0.4)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(xPixel, chart.chartArea.top);
        ctx.lineTo(xPixel, chart.chartArea.bottom);
        ctx.stroke();
        ctx.restore();

        // "Now" label
        ctx.save();
        ctx.fillStyle = 'rgba(255,255,255,0.5)';
        ctx.font = '10px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('Now', xPixel, chart.chartArea.top - 4);
        ctx.restore();
      }
    };

    // Insulin label plugin
    var insulinLabelPlugin = {
      id: 'insulinLabels',
      afterDraw: function (chartInstance) {
        var xScale = chartInstance.scales.x;
        var ctx = chartInstance.ctx;
        ctx.save();
        ctx.font = '11px -apple-system, sans-serif';
        ctx.fillStyle = '#f97316';
        ctx.textAlign = 'center';

        var labels = [];
        for (var i = 0; i < insulinData.length; i++) {
          var xPixel = xScale.getPixelForValue(insulinData[i].x);
          if (xPixel < chartInstance.chartArea.left || xPixel > chartInstance.chartArea.right) continue;
          // Offset labels vertically to avoid overlap
          var yBase = chartInstance.chartArea.bottom - 24;
          for (var j = 0; j < labels.length; j++) {
            if (Math.abs(labels[j].x - xPixel) < 60) {
              yBase -= 16;
            }
          }
          labels.push({ x: xPixel, y: yBase });
          ctx.fillText(insulinData[i].label, xPixel, yBase);
        }
        ctx.restore();
      }
    };

    if (chart) {
      chart.destroy();
    }

    chart = new Chart(ctx, {
      type: 'line',
      data: {
        datasets: [
          {
            label: 'Glucose (mg/dL)',
            data: glucoseData,
            borderColor: '#3b82f6',
            backgroundColor: 'rgba(59, 130, 246, 0.1)',
            borderWidth: 2,
            pointRadius: 2,
            pointBackgroundColor: '#3b82f6',
            tension: 0.3,
            yAxisID: 'y',
            order: 1,
          },
          {
            label: 'Insulin (units)',
            data: insulinData.map(function (d) { return { x: d.x, y: settings.graphDisplayLow + 10 }; }),
            type: 'bar',
            backgroundColor: 'rgba(249, 115, 22, 0.7)',
            borderColor: '#f97316',
            borderWidth: 1,
            barThickness: 3,
            yAxisID: 'y',
            order: 2,
          },
          {
            label: 'IOB (units)',
            data: iobCurve,
            borderColor: 'rgba(249, 115, 22, 0.6)',
            backgroundColor: 'rgba(249, 115, 22, 0.15)',
            borderWidth: 1.5,
            pointRadius: 0,
            fill: true,
            tension: 0.4,
            yAxisID: 'y1',
            order: 3,
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'nearest', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#333',
            titleColor: '#fff',
            bodyColor: '#fff',
            callbacks: {
              title: function (items) {
                if (items.length > 0) {
                  return formatTime12(new Date(items[0].parsed.x));
                }
                return '';
              },
              label: function (item) {
                if (item.datasetIndex === 0) return 'Glucose: ' + item.parsed.y + ' mg/dL';
                if (item.datasetIndex === 2) return 'IOB: ' + item.parsed.y.toFixed(1) + ' u';
                return '';
              }
            }
          }
        },
        scales: {
          x: {
            type: 'time',
            min: windowStart,
            max: windowEnd,
            time: {
              unit: 'hour',
              displayFormats: { hour: 'h:mm a' },
              tooltipFormat: 'h:mm a'
            },
            grid: { color: 'rgba(255,255,255,0.06)' },
            ticks: { color: '#a3a3a3', font: { size: 11 }, maxTicksLimit: 7 }
          },
          y: {
            position: 'left',
            min: settings.graphDisplayLow,
            max: settings.graphDisplayHigh,
            grid: { color: 'rgba(255,255,255,0.06)' },
            ticks: {
              color: '#a3a3a3',
              font: { size: 11 },
              stepSize: 50,
              callback: function (v) { return v + ''; }
            },
            title: { display: false }
          },
          y1: {
            position: 'right',
            min: 0,
            max: maxIOB,
            grid: { drawOnChartArea: false },
            ticks: {
              color: 'rgba(249,115,22,0.6)',
              font: { size: 10 },
              callback: function (v) { return v + 'u'; }
            },
            title: { display: false }
          }
        }
      },
      plugins: [targetPlugin, nowLinePlugin, insulinLabelPlugin]
    });
  }

  // ── CSV Parser ────────────────────────────────────────────
  function parseCSV(text) {
    var lines = text.split(/\r?\n/);
    if (lines.length < 2) return { readings: [], skipped: 0 };

    // Parse header
    var header = parseCSVLine(lines[0]);
    var headerLower = header.map(function (h) { return h.toLowerCase().trim(); });

    // Find timestamp column
    var tsIdx = -1;
    var tsNames = ['date', 'timestamp', 'start', 'startdate', 'start date'];
    for (var i = 0; i < headerLower.length; i++) {
      if (tsNames.indexOf(headerLower[i]) >= 0) { tsIdx = i; break; }
    }

    // Find value column
    var valIdx = -1;
    var valNames = ['value', 'qty', 'quantity', 'blood glucose', 'glucose'];
    for (var i = 0; i < headerLower.length; i++) {
      if (valNames.indexOf(headerLower[i]) >= 0) { valIdx = i; break; }
    }

    if (tsIdx === -1 || valIdx === -1) {
      return { readings: [], skipped: lines.length - 1, error: 'Could not find required columns (timestamp and glucose value).' };
    }

    var readings = [];
    var skipped = 0;

    for (var i = 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      var cols = parseCSVLine(lines[i]);
      if (cols.length <= Math.max(tsIdx, valIdx)) { skipped++; continue; }

      var ts = parseTimestamp(cols[tsIdx].trim());
      var val = parseFloat(cols[valIdx].trim());
      if (!ts || isNaN(val) || val < 20 || val > 600) { skipped++; continue; }

      readings.push({
        id: uuid(),
        timestamp: ts.toISOString(),
        value: Math.round(val),
        source: 'import'
      });
    }

    return { readings: readings, skipped: skipped };
  }

  function parseCSVLine(line) {
    var result = [];
    var current = '';
    var inQuotes = false;
    for (var i = 0; i < line.length; i++) {
      var c = line[i];
      if (inQuotes) {
        if (c === '"') {
          if (i + 1 < line.length && line[i + 1] === '"') {
            current += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          current += c;
        }
      } else {
        if (c === '"') {
          inQuotes = true;
        } else if (c === ',') {
          result.push(current);
          current = '';
        } else {
          current += c;
        }
      }
    }
    result.push(current);
    return result;
  }

  function parseTimestamp(str) {
    // Try ISO 8601 first
    var d = new Date(str);
    if (!isNaN(d.getTime())) return d;

    // Try common US formats: MM/DD/YYYY HH:MM:SS
    var match = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
    if (match) {
      var month = parseInt(match[1]) - 1;
      var day = parseInt(match[2]);
      var year = parseInt(match[3]);
      var hours = parseInt(match[4]);
      var mins = parseInt(match[5]);
      var secs = match[6] ? parseInt(match[6]) : 0;
      if (match[7]) {
        var ampm = match[7].toUpperCase();
        if (ampm === 'PM' && hours < 12) hours += 12;
        if (ampm === 'AM' && hours === 12) hours = 0;
      }
      d = new Date(year, month, day, hours, mins, secs);
      if (!isNaN(d.getTime())) return d;
    }

    return null;
  }

  function importReadings(newReadings) {
    // Deduplicate based on timestamp + value
    var existingSet = {};
    for (var i = 0; i < glucoseReadings.length; i++) {
      var key = glucoseReadings[i].timestamp + '|' + glucoseReadings[i].value;
      existingSet[key] = true;
    }

    var imported = 0;
    var dupes = 0;
    for (var i = 0; i < newReadings.length; i++) {
      var key = newReadings[i].timestamp + '|' + newReadings[i].value;
      if (existingSet[key]) {
        dupes++;
      } else {
        glucoseReadings.push(newReadings[i]);
        existingSet[key] = true;
        imported++;
      }
    }

    if (imported > 0) {
      glucoseReadings.sort(function (a, b) {
        return new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
      });
      saveGlucose();
    }

    return { imported: imported, duplicates: dupes };
  }

  // ── Refresh everything ────────────────────────────────────
  function refresh() {
    updateIOBDisplay();
    updateLastUpdate();
    buildChart();
  }

  // ── Event Handlers ────────────────────────────────────────
  function initEvents() {
    // Log Insulin button
    document.getElementById('log-insulin-btn').addEventListener('click', function () {
      document.getElementById('dose-units').value = '';
      document.getElementById('dose-time').value = toLocalISOString(new Date());
      document.getElementById('insulin-modal').classList.remove('hidden');
    });

    // Dose increment/decrement
    document.getElementById('dose-inc').addEventListener('click', function () {
      var input = document.getElementById('dose-units');
      var val = parseInt(input.value) || 0;
      input.value = val + 1;
    });

    document.getElementById('dose-dec').addEventListener('click', function () {
      var input = document.getElementById('dose-units');
      var val = parseInt(input.value) || 0;
      if (val > 0) input.value = val - 1;
    });

    // Dose cancel
    document.getElementById('dose-cancel').addEventListener('click', function () {
      document.getElementById('insulin-modal').classList.add('hidden');
    });

    // Dose confirm
    document.getElementById('dose-confirm').addEventListener('click', function () {
      var units = parseInt(document.getElementById('dose-units').value);
      if (!units || units <= 0) return;

      var timeVal = document.getElementById('dose-time').value;
      var timestamp = timeVal ? new Date(timeVal).toISOString() : new Date().toISOString();

      insulinDoses.push({
        id: uuid(),
        timestamp: timestamp,
        units: units,
        type: 'rapid'
      });
      saveInsulin();
      document.getElementById('insulin-modal').classList.add('hidden');
      refresh();
    });

    // Import Data button
    document.getElementById('import-data-btn').addEventListener('click', function () {
      document.getElementById('csv-file-input').click();
    });

    // File input change
    document.getElementById('csv-file-input').addEventListener('change', function (e) {
      var file = e.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function (ev) {
        var result = parseCSV(ev.target.result);
        if (result.error) {
          showImportSummary(result.error);
          return;
        }
        if (result.readings.length === 0 && result.skipped === 0) {
          showImportSummary('The file appears to be empty.');
          return;
        }
        if (result.readings.length === 0) {
          showImportSummary('No valid glucose readings found. ' + result.skipped + ' rows skipped.');
          return;
        }

        var importResult = importReadings(result.readings);
        var msg = 'Imported ' + importResult.imported + ' readings';
        if (importResult.duplicates > 0) {
          msg += ' (' + importResult.duplicates + ' duplicates skipped)';
        }
        if (result.skipped > 0) {
          msg += '. ' + result.skipped + ' invalid rows skipped.';
        }

        // Date range
        var first = new Date(result.readings[0].timestamp);
        var last = new Date(result.readings[result.readings.length - 1].timestamp);
        var opts = { month: 'short', day: 'numeric' };
        msg += '\nDate range: ' + first.toLocaleDateString(undefined, opts) + ' – ' + last.toLocaleDateString(undefined, opts);

        showImportSummary(msg);
        refresh();
      };
      reader.readAsText(file);
      // Reset so same file can be re-imported
      e.target.value = '';
    });

    // Import OK
    document.getElementById('import-ok').addEventListener('click', function () {
      document.getElementById('import-modal').classList.add('hidden');
    });

    // Settings
    document.getElementById('settings-btn').addEventListener('click', function () {
      document.getElementById('setting-dia').value = settings.durationOfInsulinAction / 60;
      document.getElementById('setting-dia-val').textContent = (settings.durationOfInsulinAction / 60).toString();
      document.getElementById('setting-peak').value = settings.insulinPeakTime;
      document.getElementById('setting-low').value = settings.targetRangeLow;
      document.getElementById('setting-high').value = settings.targetRangeHigh;
      document.getElementById('settings-modal').classList.remove('hidden');
    });

    document.getElementById('setting-dia').addEventListener('input', function () {
      document.getElementById('setting-dia-val').textContent = this.value;
    });

    document.getElementById('settings-save').addEventListener('click', function () {
      settings.durationOfInsulinAction = parseFloat(document.getElementById('setting-dia').value) * 60;
      settings.insulinPeakTime = parseInt(document.getElementById('setting-peak').value);
      settings.targetRangeLow = parseInt(document.getElementById('setting-low').value);
      settings.targetRangeHigh = parseInt(document.getElementById('setting-high').value);
      saveSettings();
      document.getElementById('settings-modal').classList.add('hidden');
      refresh();
    });

    // Export JSON
    document.getElementById('export-data-btn').addEventListener('click', function () {
      var data = {
        glucoseReadings: glucoseReadings,
        insulinDoses: insulinDoses,
        settings: settings,
        exportDate: new Date().toISOString()
      };
      var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'insulin-tracker-export-' + new Date().toISOString().slice(0, 10) + '.json';
      a.click();
      URL.revokeObjectURL(url);
    });

    // Clear data
    document.getElementById('clear-data-btn').addEventListener('click', function () {
      document.getElementById('confirm-modal').classList.remove('hidden');
    });

    document.getElementById('confirm-cancel').addEventListener('click', function () {
      document.getElementById('confirm-modal').classList.add('hidden');
    });

    document.getElementById('confirm-clear').addEventListener('click', function () {
      glucoseReadings = [];
      insulinDoses = [];
      saveGlucose();
      saveInsulin();
      document.getElementById('confirm-modal').classList.add('hidden');
      document.getElementById('settings-modal').classList.add('hidden');
      refresh();
    });

    // Close modals on backdrop click
    document.querySelectorAll('.modal-backdrop').forEach(function (el) {
      el.addEventListener('click', function () {
        el.closest('.modal').classList.add('hidden');
      });
    });

    // Install prompt
    var isStandalone = window.navigator.standalone || window.matchMedia('(display-mode: standalone)').matches;
    var isDismissed = localStorage.getItem(KEYS.installDismissed);
    if (!isStandalone && !isDismissed && /iPhone|iPad|iPod/.test(navigator.userAgent)) {
      document.getElementById('install-prompt').classList.remove('hidden');
    }

    document.getElementById('dismiss-install').addEventListener('click', function () {
      document.getElementById('install-prompt').classList.add('hidden');
      localStorage.setItem(KEYS.installDismissed, '1');
    });
  }

  function showImportSummary(msg) {
    document.getElementById('import-summary').textContent = msg;
    document.getElementById('import-modal').classList.remove('hidden');
  }

  // ── Init ──────────────────────────────────────────────────
  function init() {
    loadData();
    initEvents();
    refresh();

    // Update IOB every 60 seconds
    iobUpdateInterval = setInterval(function () {
      updateIOBDisplay();
      buildChart();
    }, 60000);
  }

  // ── Service Worker Registration ───────────────────────────
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(function (err) {
      console.log('SW registration failed:', err);
    });
  }

  // Start
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
