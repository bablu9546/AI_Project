export class ApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

async function request(path, options = {}) {
  let response;
  try {
    response = await fetch(path, {
      ...options,
      credentials: 'include',
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers
      }
    });
  } catch {
    throw new ApiError('The local service is unavailable.', 0);
  }
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(data.error || 'The request could not be completed.', response.status);
  return data;
}

export const api = {
  health: () => request('/api/health'),
  login: (email, password) => request('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  me: () => request('/api/auth/me'),
  logout: () => request('/api/auth/logout', { method: 'POST' }),
  changePassword: (currentPassword, newPassword) => request('/api/auth/password', { method: 'PATCH', body: JSON.stringify({ currentPassword, newPassword }) }),
  getUsers: () => request('/api/users'),
  createUser: (email, temporaryPassword, role) => request('/api/users', { method: 'POST', body: JSON.stringify({ email, temporaryPassword, role }) }),
  getTransactions: (offset = 0) => request(`/api/transactions?limit=250&offset=${offset}`),
  getModel: () => request('/api/model'),
  getDashboard: () => request('/api/dashboard'),
  saveTransaction: (transaction) => request('/api/transactions', { method: 'POST', body: JSON.stringify(transaction) }),
  reviewTransaction: (id, isFraud, note) => request(`/api/transactions/${encodeURIComponent(id)}/review`, {
    method: 'PATCH', body: JSON.stringify({ isFraud, note })
  })
};

