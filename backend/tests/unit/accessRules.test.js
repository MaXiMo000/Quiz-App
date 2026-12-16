import { requireSelfOrAdmin } from "../../middleware/auth.js";
import { getAllUsers, updateUserRole } from "../../controllers/userController.js";
import cache from "../../middleware/cache.js";
import cacheService from "../../services/cacheService.js";
import User from "../../models/User.js";
import jwt from "jsonwebtoken";

jest.mock("../../models/User.js", () => ({
    __esModule: true,
    default: { find: jest.fn(), findById: jest.fn() },
}));
jest.mock("../../models/XPLog.js");
jest.mock("jsonwebtoken", () => ({ __esModule: true, default: { sign: jest.fn(), verify: jest.fn() } }));
jest.mock("../../services/cacheService.js", () => ({
    __esModule: true,
    default: { get: jest.fn(), set: jest.fn(), del: jest.fn(), delByPattern: jest.fn() },
}));

const response = () => {
    const res = { set: jest.fn(), json: jest.fn() };
    res.status = jest.fn().mockReturnValue(res);
    return res;
};

describe("requireSelfOrAdmin", () => {
    const run = (user, id) => {
        const next = jest.fn();
        const res = response();
        requireSelfOrAdmin("id")({ user, params: { id }, originalUrl: "/x" }, res, next);
        return { next, res };
    };

    it("lets a user reach their own data", () => {
        expect(run({ id: "u1", role: "user" }, "u1").next).toHaveBeenCalled();
    });

    it("lets an admin reach anyone's data", () => {
        expect(run({ id: "a1", role: "admin" }, "u1").next).toHaveBeenCalled();
    });

    it("blocks another user's data", () => {
        const { next, res } = run({ id: "u2", role: "user" }, "u1");
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
    });
});

describe("updateUserRole", () => {
    const target = () => ({ _id: "u1", name: "n", email: "e", role: "user", save: jest.fn().mockResolvedValue(true) });

    beforeEach(() => {
        jwt.sign.mockReturnValue("token");
    });

    it("lets a member switch their own plan to premium", async () => {
        const user = target();
        User.findById.mockResolvedValue(user);
        const res = response();
        await updateUserRole({ user: { id: "u1", role: "user" }, body: { userId: "u1", role: "premium" } }, res);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(user.role).toBe("premium");
    });

    it("refuses a member who asks for admin", async () => {
        const res = response();
        await updateUserRole({ user: { id: "u1", role: "user" }, body: { userId: "u1", role: "admin" } }, res);
        expect(res.status).toHaveBeenCalledWith(403);
        expect(User.findById).not.toHaveBeenCalled();
    });

    it("refuses a member who changes someone else", async () => {
        const res = response();
        await updateUserRole({ user: { id: "u2", role: "user" }, body: { userId: "u1", role: "premium" } }, res);
        expect(res.status).toHaveBeenCalledWith(403);
    });

    it("lets an admin change anyone", async () => {
        const user = target();
        User.findById.mockResolvedValue(user);
        const res = response();
        await updateUserRole({ user: { id: "a1", role: "admin" }, body: { userId: "u1", role: "admin" } }, res);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(user.role).toBe("admin");
    });

    it("rejects an unknown role", async () => {
        const res = response();
        await updateUserRole({ user: { id: "a1", role: "admin" }, body: { userId: "u1", role: "root" } }, res);
        expect(res.status).toHaveBeenCalledWith(400);
    });
});

describe("getAllUsers", () => {
    it("never returns password hashes or login IPs", async () => {
        const select = jest.fn().mockResolvedValue([]);
        User.find.mockReturnValue({ select });
        await getAllUsers({}, response());
        expect(select).toHaveBeenCalledWith("-password -lastLoginIP -loginIPHistory");
    });
});

describe("cache keys", () => {
    const keysFor = async (url) => {
        cacheService.get.mockResolvedValue(null);
        await cache({ method: "GET", originalUrl: url, user: { id: "u1" } }, response(), jest.fn());
        return cacheService.get.mock.calls.map(([key]) => key);
    };

    it("keeps a route missing from both lists per user", async () => {
        expect(await keysFor("/api/social/blocked")).toContain("/api/social/blocked:user:u1");
    });

    it("keeps a dashboard for one user out of another's cache", async () => {
        expect(await keysFor("/api/dashboard/u2")).toContain("/api/dashboard/u2:user:u1");
    });

    it("shares global routes", async () => {
        expect(await keysFor("/api/leaderboard/weekly")).toEqual(["/api/leaderboard/weekly"]);
    });
});
