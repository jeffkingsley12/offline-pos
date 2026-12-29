const lastSync = 'undefined';
try {
  console.log(new Date(lastSync).toISOString());
} catch(e) {
  console.log('Caught:', e.message);
}
