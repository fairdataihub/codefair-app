import type { User } from "lucia";

// The signed-in user as /api/user returns it. The GitHub token stays on the server.
type SessionUser = Omit<User, "access_token">;

export const useUser = () => {
  return useState<SessionUser | null>("user", () => null);
};

type OrgOption = {
  id: number | string | undefined;
  name: string | undefined;
  avatar: string;
  description: string;
};

export const useOrgs = () => {
  return useState<OrgOption[] | null>("orgs", () => null);
};

export const useAuthenticatedUser = () => {
  const user = useUser();
  return computed(() => {
    const userValue = unref(user);
    if (!userValue) {
      throw createError(
        "useAuthenticatedUser() can only be used in protected pages",
      );
    }
    return userValue;
  });
};
