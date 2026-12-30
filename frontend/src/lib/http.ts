import { get } from 'svelte/store';
import { auth } from './auth.svelte';
import {backendUrl} from "$lib/config";
import { reportConnectivityLoss, reportConnectivityRestored } from './connectivity';
import { createTokenManager } from './tokenManagerFactory';
import type { TokenManager } from './tokenManager';
import { TokenExpiredError as TokenManagerExpiredError, TokenRefreshError } from './tokenManager';

export interface ApiError extends Error {
  status?: number;
  code?: string;
}

export interface HttpOptions extends RequestInit {
  /**
   * Don't open a "Reconnecting…" connectivity episode if this request fails at
   * the network level. For OPPORTUNISTIC requests only — ones the user is not
   * waiting on, where a failure leaves a working page behind. A lazy-loaded
   * next page is the case this exists for: the failure is local to one control,
   * and declaring the whole app offline over it is wrong twice. For a user it
   * over-reports (their page still works, and the caller shows the failure on
   * the control itself); for Googlebot it never clears, because the episode
   * only closes when a request reaches the server and every API request —
   * including connectivity.ts's own /api/debug probe — is refused by
   * api.hillview.cz/robots.txt. That left a permanent warning banner in the
   * rendered page.
   */
  quiet?: boolean;
  /**
   * Give up on a request the server has not answered in this long. Counted from
   * when it is sent, not from the call: waiting for a token refresh first does
   * not use it up. Replaces `signal`; ignored by browsers without
   * AbortSignal.timeout.
   */
  timeoutMs?: number;
}

export class TokenExpiredError extends Error implements ApiError {
  status = 401;
  code = 'TOKEN_EXPIRED';

  constructor(message = 'Your session has expired. Please log in again.') {
    super(message);
    this.name = 'TokenExpiredError';
  }
}

export class HttpClient {
  private baseURL: string;
  private tokenManager: TokenManager | null = null;

  constructor(baseURL: string) {
    this.baseURL = baseURL;
  }

  private getTokenManager(): TokenManager {
    if (!this.tokenManager) {
      this.tokenManager = createTokenManager();
    }
    return this.tokenManager;
  }

  private async makeRequest(url: string, options: HttpOptions = {}): Promise<Response> {
    const { quiet, timeoutMs, ...init } = options;
    const timeout = () => {
      const signal = timeoutMs ? AbortSignal.timeout?.(timeoutMs) : undefined;
      return signal ? { signal } : {};
    };
    const fullUrl = url.startsWith('http') ? url : `${this.baseURL}${url}`;

    try {
      // Get valid token (will auto-refresh if needed)
      const token = await this.getTokenManager().getValidToken();

      // Prepare headers
      const headers: Record<string, string> = {
        ...(init.headers as Record<string, string> || {}),
      };

      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }

      const response = await fetch(fullUrl, {
        ...init,
        ...timeout(),
        headers,
      });

      // Reaching the server at all (any status) ends a connectivity episode.
      reportConnectivityRestored();

      // Handle authentication errors
      if (response.status === 401) {
        // Only attempt refresh if we actually sent an auth token that was rejected
        if (token) {
          console.warn('🢄[HTTP] Received 401 Unauthorized response, attempting token refresh');

          // Force refresh (backend rejected the previous token). A terminal failure
          // logs out and throws (handled in the catch below); a transient failure
          // returns null with the session intact.
          const newToken = await this.getTokenManager().getValidToken(true);
          if (newToken && newToken !== token) {
            const retryHeaders = {
              ...headers,
              'Authorization': `Bearer ${newToken}`
            };

            return await fetch(fullUrl, {
              ...init,
              ...timeout(),
              headers: retryHeaders,
            });
          }

          // No fresh token and nothing was thrown → transient refresh failure
          // (couldn't reach the server to refresh). Surface it as a connectivity
          // problem, not the original 401, and keep the session intact.
          console.warn('🢄[HTTP] Could not refresh token (transient); surfacing connection error, keeping session');
          throw new Error('Could not reach the server to refresh the session');
        } else {
          // No token was sent, so this is just an unauthenticated request to a protected endpoint
          // Don't attempt refresh or logout, just return the 401 response
        }
      }

      return response;

    } catch (error) {
      // Handle TokenManager errors. The token manager has already logged out
      // (generation-guarded, see getValidToken in webTokenManager.ts) before
      // throwing; logging out here as well used to tear the session down twice,
      // with two concurrent navigations to /login.
      if (error instanceof TokenManagerExpiredError || error instanceof TokenRefreshError) {
        console.warn('🢄[HTTP] TokenManager error:', error.message);
        throw new TokenExpiredError();
      }

      // Re-throw our custom errors
      if (error instanceof TokenExpiredError) {
        throw error;
      }

      // Network-level failure → soft, self-healing "Reconnecting…" episode
      // (connectivity.ts) instead of a hard persistent error: at phone-wake
      // requests routinely fail for a few seconds while Android re-attaches
      // the network. Navigation aborts are not connectivity problems.
      const errorMessage = error instanceof Error ? error.message : 'Network error';
      if ((error as { name?: string })?.name !== 'AbortError' && !quiet) {
        reportConnectivityLoss();
      }

      // Wrap other errors
      const apiError = new Error(errorMessage) as ApiError;
      apiError.status = 0;
      throw apiError;
    }
  }

  async get(url: string, options: HttpOptions = {}): Promise<Response> {
    return this.makeRequest(url, { ...options, method: 'GET' });
  }

  async post(url: string, data?: any, options: RequestInit = {}): Promise<Response> {
    const requestOptions: RequestInit = { ...options, method: 'POST' };

    if (data) {
      if (data instanceof FormData) {
        requestOptions.body = data;
      } else {
        requestOptions.headers = {
          'Content-Type': 'application/json',
          ...requestOptions.headers,
        };
        requestOptions.body = JSON.stringify(data);
      }
    }

    return this.makeRequest(url, requestOptions);
  }

  async put(url: string, data?: any, options: RequestInit = {}): Promise<Response> {
    const requestOptions: RequestInit = { ...options, method: 'PUT' };

    if (data) {
      if (data instanceof FormData) {
        requestOptions.body = data;
      } else {
        requestOptions.headers = {
          'Content-Type': 'application/json',
          ...requestOptions.headers,
        };
        requestOptions.body = JSON.stringify(data);
      }
    }

    return this.makeRequest(url, requestOptions);
  }

  async patch(url: string, data?: any, options: RequestInit = {}): Promise<Response> {
    const requestOptions: RequestInit = { ...options, method: 'PATCH' };

    if (data) {
      if (data instanceof FormData) {
        requestOptions.body = data;
      } else {
        requestOptions.headers = {
          'Content-Type': 'application/json',
          ...requestOptions.headers,
        };
        requestOptions.body = JSON.stringify(data);
      }
    }

    return this.makeRequest(url, requestOptions);
  }

  async delete(url: string, data?: any, options: RequestInit = {}): Promise<Response> {
    const requestOptions: RequestInit = { ...options, method: 'DELETE' };

    if (data) {
      if (data instanceof FormData) {
        requestOptions.body = data;
      } else {
        requestOptions.headers = {
          'Content-Type': 'application/json',
          ...requestOptions.headers,
        };
        requestOptions.body = JSON.stringify(data);
      }
    }

    return this.makeRequest(url, requestOptions);
  }
}

// Global HTTP client instance
export const http = new HttpClient(backendUrl);

// Helper function to handle API errors consistently
export function handleApiError(error: unknown): string {
  if (error instanceof TokenExpiredError) {
    return 'Your session has expired. Please log in again.';
  }

  if (error instanceof Error) {
    return error.message;
  }

  return 'An unexpected error occurred';
}
