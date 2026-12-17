const mqtt = require('mqtt');
const crypto = require('crypto');

const client = mqtt.connect('mqtt://broker.hivemq.com:1883');
const SECRET = "logitrust_hardware_key_2026";
const SENSOR_ID = "64:A7:35:DB:51:10";

const START = { lat: 17.3850, lon: 78.4867 };
const END = { lat: 13.0827, lon: 80.2707 };

const DURATION_MS = 2 * 60 * 1000;
const INTERVAL_MS = 3000;
const STEPS = DURATION_MS / INTERVAL_MS;

let currentStep = 0;

client.on('connect', () => {
  console.log('Connected. Starting 2-minute journey simulation for ' + SENSOR_ID);
  console.log('NOTE: Unplug your Arduino while this runs so the map doesnt glitch!');
  
  const interval = setInterval(() => {
    if (currentStep > STEPS) {
      clearInterval(interval);
      console.log('Journey complete!');
      process.exit(0);
    }
    const progress = currentStep / STEPS;
    const currentLat = START.lat + (END.lat - START.lat) * progress;
    const currentLon = START.lon + (END.lon - START.lon) * progress;
    
    // We send -1 and 1 here because the backend has a +24 and +59 blanket offset.
    // This makes the final values 23.0°C and 60.0%
    const temp = -1.0; 
    const hum = 1.0; 
    
    const timestamp = Math.floor(Date.now() / 1000);
    const tempStr = temp.toFixed(1);
    const rawData = SECRET + SENSOR_ID + timestamp + tempStr;
    const signature = "0x" + crypto.createHash('sha256').update(rawData).digest('hex');
    
    const payload = {
      sensorId: SENSOR_ID, 
      temperature: temp, 
      humidity: hum,
      timestamp: timestamp, 
      latitude: currentLat, 
      longitude: currentLon,
      gpsLock: true, 
      signature: signature
    };
    client.publish('logitrust/telemetry/yashas', JSON.stringify(payload));
    console.log(`[Step ${currentStep}/${STEPS}] GPS: ${currentLat.toFixed(4)}, ${currentLon.toFixed(4)}`);
    currentStep++;
  }, INTERVAL_MS);
});
