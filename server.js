
const express = require("express");

const app = express();
const PORT = process.env.PORT || 10000;

const API = "https://api.coindcx.com";
const PUBLIC_API = "https://public.coindcx.com";

app.use(express.json());
app.use(express.static(__dirname));

let scanRunning = false;
let lastScan = null;
let lastScanTime = 0;

async function apiRequest(url) {
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(20000)
  });

  if (!response.ok) {
    throw new Error("CoinDCX API HTTP " + response.status);
  }

  return response.json();
}

// ACTIVE USDT FUTURES INSTRUMENTS
async function getInstruments() {
  const url =
    API +
    "/exchange/v1/derivatives/futures/data/active_instruments?margin_currency_short_name[]=USDT";

  const data = await apiRequest(url);

  if (!Array.isArray(data)) {
    throw new Error("Invalid active instruments response");
  }

  return data
    .filter(item => {
      if (typeof item === "string") return true;
      return item && item.pair &&
        (!item.status || item.status === "active");
    })
    .map(item => typeof item === "string" ? item : item.pair);
}

// 5-MINUTE FUTURES CANDLES
async function getCandles(pair) {
  const now = Math.floor(Date.now() / 1000);
  const from = now - (5 * 60 * 220);

  const url = new URL(PUBLIC_API + "/market_data/candlesticks");

  url.searchParams.set("pair", pair);
  url.searchParams.set("from", String(from));
  url.searchParams.set("to", String(now));
  url.searchParams.set("resolution", "5");
  url.searchParams.set("pcode", "f");

  const response = await apiRequest(url.toString());

  if (response.s && response.s !== "ok") {
    throw new Error("Candle API returned " + response.s);
  }

  return (response.data || [])
    .map(x => ({
      time: Number(x.time),
      open: Number(x.open),
      high: Number(x.high),
      low: Number(x.low),
      close: Number(x.close),
      volume: Number(x.volume || 0)
    }))
    .filter(x =>
      x.close > 0 &&
      Number.isFinite(x.close) &&
      x.time + 300000 <= Date.now()
    )
    .sort((a, b) => a.time - b.time);
}

// PIVOT DETECTION
function getPivots(candles, type) {
  const points = [];

  for (let i = 3; i < candles.length - 3; i++) {
    const value = type === "HIGH"
      ? candles[i].high
      : candles[i].low;

    let valid = true;

    for (let j = i - 3; j <= i + 3; j++) {
      if (j === i) continue;

      if (type === "HIGH" && candles[j].high >= value) {
        valid = false;
      }

      if (type === "LOW" && candles[j].low <= value) {
        valid = false;
      }
    }

    if (valid) points.push({ index: i, price: value });
  }

  return points;
}

// EMA
function calculateEMA(values, period) {
  if (!values.length) return 0;

  const multiplier = 2 / (period + 1);
  let result = values[0];

  for (let i = 1; i < values.length; i++) {
    result =
      values[i] * multiplier +
      result * (1 - multiplier);
  }

  return result;
}

// TRENDLINE
function trendlineValue(a, b, index) {
  if (b.index === a.index) return b.price;

  return a.price +
    (b.price - a.price) *
    (index - a.index) /
    (b.index - a.index);
}

// MAIN SMC ANALYSIS
function analyzeSMC(candles) {
  if (candles.length < 100) return null;

  const highs = getPivots(candles, "HIGH");
  const lows = getPivots(candles, "LOW");

  if (highs.length < 4 || lows.length < 4) return null;

  const lastIndex = candles.length - 1;
  const last = candles[lastIndex];

  const previousHighs = highs.filter(x => x.index < lastIndex);
  const previousLows = lows.filter(x => x.index < lastIndex);

  const h1 = previousHighs.at(-2);
  const h2 = previousHighs.at(-1);
  const l1 = previousLows.at(-2);
  const l2 = previousLows.at(-1);

  if (!h1 || !h2 || !l1 || !l2) return null;

  const bullishTrend =
    h2.price > h1.price &&
    l2.price > l1.price;

  const bearishTrend =
    h2.price < h1.price &&
    l2.price < l1.price;

  if (!bullishTrend && !bearishTrend) return null;

  const direction = bullishTrend ? "SELL" : "BUY";

  const closes = candles.map(x => x.close);
  const ema20 = calculateEMA(closes.slice(-80), 20);
  const ema50 = calculateEMA(closes.slice(-100), 50);

  // 1. TRENDLINE BREAK
  const trendlineBreak = direction === "SELL"
    ? last.close < trendlineValue(l1, l2, lastIndex) &&
      last.close < ema20
    : last.close > trendlineValue(h1, h2, lastIndex) &&
      last.close > ema20;

  if (!trendlineBreak) return null;

  // 2. LIQUIDITY SWEEP
  const sweepIndex = candles.findIndex((c, i) =>
    i >= lastIndex - 20 &&
    i < lastIndex - 5 &&
    (
      direction === "SELL"
        ? c.high > h2.price && c.close < h2.price
        : c.low < l2.price && c.close > l2.price
    )
  );

  if (sweepIndex < 0) return null;

  // 3. CHoCH AFTER SWEEP
  const protectedLevel = direction === "SELL"
    ? l2.price
    : h2.price;

  let chochIndex = -1;

  for (let i = sweepIndex + 1; i < lastIndex - 2; i++) {
    if (
      direction === "SELL"
        ? candles[i].close < protectedLevel
        : candles[i].close > protectedLevel
    ) {
      chochIndex = i;
      break;
    }
  }

  if (chochIndex < 0) return null;

  // 4. BOS AFTER CHoCH
  let bosIndex = -1;

  for (let i = chochIndex + 1; i < lastIndex - 1; i++) {
    const previous = candles.slice(Math.max(0, i - 5), i);
    if (!previous.length) continue;

    const reference = direction === "SELL"
      ? Math.min(...previous.map(x => x.low))
      : Math.max(...previous.map(x => x.high));

    if (
      direction === "SELL"
        ? candles[i].close < reference
        : candles[i].close > reference
    ) {
      bosIndex = i;
      break;
    }
  }

  if (bosIndex < 0) return null;

  // 5. FVG AFTER BOS
  let fvg = null;

  for (let i = bosIndex + 2; i < lastIndex; i++) {
    const first = candles[i - 2];
    const middle = candles[i - 1];
    const third = candles[i];

    if (
      direction === "SELL" &&
      first.low > third.high &&
      middle.close < middle.open
    ) {
      fvg = {
        low: third.high,
        high: first.low,
        index: i
      };
      break;
    }

    if (
      direction === "BUY" &&
      first.high < third.low &&
      middle.close > middle.open
    ) {
      fvg = {
        low: first.high,
        high: third.low,
        index: i
      };
      break;
    }
  }

  if (!fvg) return null;

  // 6. FVG RETEST
  const retested = candles
    .slice(fvg.index + 1, lastIndex + 1)
    .some(c => c.low <= fvg.high && c.high >= fvg.low);

  if (!retested) return null;

  // 7. REJECTION CANDLE
  const range = last.high - last.low;
  if (range <= 0) return null;

  const rejection = direction === "SELL"
    ? last.close < last.open &&
      (last.open - last.close) / range >= 0.40 &&
      last.close < fvg.low
    : last.close > last.open &&
      (last.close - last.open) / range >= 0.40 &&
      last.close > fvg.high;

  if (!rejection) return null;

  // VOLUME CONFIRMATION
  const volumeBars = candles.slice(-21, -1);

  const averageVolume =
    volumeBars.reduce((sum, c) => sum + c.volume, 0) /
    Math.max(volumeBars.length, 1);

  if (averageVolume > 0 && last.volume < averageVolume * 0.80) {
    return null;
  }

  // ENTRY, SL AND TARGET
  const entry = last.close;

  const stopLoss = direction === "SELL"
    ? Math.max(last.high, fvg.high)
    : Math.min(last.low, fvg.low);

  const risk = Math.abs(entry - stopLoss);
  if (risk <= 0) return null;

  const target = direction === "SELL"
    ? entry - risk * 2
    : entry + risk * 2;

  return {
    signal: direction,
    entry,
    stopLoss,
    target,
    fvgLow: fvg.low,
    fvgHigh: fvg.high,
    structure: "TRENDLINE BREAK + CHoCH + BOS",
    liquiditySweep: direction === "SELL"
      ? "BUY SIDE SWEEP"
      : "SELL SIDE SWEEP",
    rejection: true,
    volumeConfirmed: true,
    time: new Date(last.time).toISOString(),
    candleTime: last.time
  };
}

// SCAN ALL PAIRS
async function scanAll() {
  if (scanRunning) {
    throw new Error("Scan already running");
  }

  scanRunning = true;

  try {
    const instruments = await getInstruments();

    if (!instruments.length) {
      throw new Error("No active USDT futures instruments found");
    }

    const signals = [];
    let completed = 0;
    let errors = 0;
    let cursor = 0;

    async function worker() {
      while (cursor < instruments.length) {
        const pair = instruments[cursor++];

        try {
          const candles = await getCandles(pair);
          const result = analyzeSMC(candles);

          if (result) {
            signals.push({ pair, ...result });
          }
        } catch (error) {
          errors++;
          console.error("Pair scan error:", pair, error.message);
        }

        completed++;
      }
    }

    await Promise.all(
      Array.from({ length: 5 }, () => worker())
    );

    const result = {
      exchange: "CoinDCX Futures",
      timeframe: "5m",
      totalPairs: instruments.length,
      scannedPairs: completed,
      errors,
      buySignals: signals.filter(x => x.signal === "BUY").length,
      sellSignals: signals.filter(x => x.signal === "SELL").length,
      signals,
      updatedAt: new Date().toISOString()
    };

    lastScan = result;
    lastScanTime = Date.now();

    return result;

  } finally {
    scanRunning = false;
  }
}

// HEALTH
app.get("/api/health", (req, res) => {
  res.json({
    status: "ONLINE",
    exchange: "CoinDCX",
    timeframe: "5m"
  });
});

// INSTRUMENTS
app.get("/api/instruments", async (req, res) => {
  try {
    const instruments = await getInstruments();

    res.json({
      total: instruments.length,
      instruments
    });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// MANUAL SCAN: FRONTEND SENDS POST
app.post("/api/scan", async (req, res) => {
  if (scanRunning) {
    return res.status(409).json({
      error: "Scan already running"
    });
  }

  try {
    const result = await scanAll();
    res.json(result);
  } catch (error) {
    console.error("Scan failed:", error);
    res.status(502).json({ error: error.message });
  }
});

// OPTIONAL GET SCAN SUPPORT
app.get("/api/scan", async (req, res) => {
  if (scanRunning) {
    return res.status(409).json({
      error: "Scan already running"
    });
  }

  try {
    if (lastScan && Date.now() - lastScanTime < 20000) {
      return res.json(lastScan);
    }

    const result = await scanAll();
    res.json(result);
  } catch (error) {
    console.error("Scan failed:", error);
    res.status(502).json({ error: error.message });
  }
});

// STATUS: RETURN FULL LAST RESULT OBJECT
app.get("/api/status", (req, res) => {
  res.json({
    running: scanRunning,
    lastUpdated: lastScanTime,
    lastResult: lastScan
  });
});

// HOME PAGE
app.get("/", (req, res) => {
  res.sendFile(__dirname + "/index.html");
});

// SERVER
app.listen(PORT, "0.0.0.0", () => {
  console.log(
    "CoinDCX SMC Reversal Scanner running on port " + PORT
  );
});
