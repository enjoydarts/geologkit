declare global {
  namespace App {
    interface Platform {
      env: {
        API?: Fetcher;
        LOCAL_API_URL?: string;
        LOCAL_OWNER_TOKEN?: string;
        API_BASE_URL?: string;
      };
    }
  }
}
export {};
