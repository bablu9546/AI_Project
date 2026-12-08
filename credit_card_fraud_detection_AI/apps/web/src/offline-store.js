const DB_NAME = 'sentinel-local-v1';
const DB_VERSION = 1;

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains('transactions')) database.createObjectStore('transactions', { keyPath: 'id' });
      if (!database.objectStoreNames.contains('settings')) database.createObjectStore('settings', { keyPath: 'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function storeRequest(storeName, mode, operation) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, mode);
    const request = operation(transaction.objectStore(storeName));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    transaction.oncomplete = () => database.close();
    transaction.onerror = () => reject(transaction.error);
  });
}

export const localStore = {
  allTransactions: () => storeRequest('transactions', 'readonly', (store) => store.getAll()),
  saveTransaction: (record) => storeRequest('transactions', 'readwrite', (store) => store.put(record)),
  getSetting: async (key) => (await storeRequest('settings', 'readonly', (store) => store.get(key)))?.value,
  saveSetting: (key, value) => storeRequest('settings', 'readwrite', (store) => store.put({ key, value })),
  clearSetting: (key) => storeRequest('settings', 'readwrite', (store) => store.delete(key))
};

