import UserQuiz from "../models/User.js";
import Quiz from "../models/Quiz.js";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import XPLog from "../models/XPLog.js";
import { unlockThemesForLevel } from "../utils/themeUtils.js";
import logger from "../utils/logger.js";
import mongoose from "mongoose";
import { sendSuccess, sendError, sendValidationError, sendNotFound, sendUnauthorized, sendCreated } from "../utils/responseHelper.js";
import AppError from "../utils/AppError.js";

/**
 * Normalize IP address (convert IPv6 loopback to IPv4, handle IPv4-mapped IPv6)
 * @param {string} ip - IP address to normalize
 * @returns {string} - Normalized IP address
 */
const normalizeIP = (ip) => {
    if (!ip || typeof ip !== "string") return ip;

    // Convert IPv6 loopback (::1) to IPv4 loopback (127.0.0.1) for consistency
    if (ip === "::1" || ip === "::") {
        return "127.0.0.1";
    }

    // Extract IPv4 from IPv4-mapped IPv6 (::ffff:192.168.1.1 -> 192.168.1.1)
    const ipv4MappedMatch = ip.match(/^::ffff:(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/);
    if (ipv4MappedMatch) {
        return ip.replace(/^::ffff:/, "");
    }

    return ip;
};

/**
 * Validate IP address format (IPv4 or IPv6)
 * @param {string} ip - IP address to validate
 * @returns {boolean} - True if valid IP format
 */
const isValidIP = (ip) => {
    if (!ip || typeof ip !== "string") return false;

    // Normalize first (convert ::1 to 127.0.0.1, etc.)
    const normalized = normalizeIP(ip);

    // IPv4 regex: 0.0.0.0 to 255.255.255.255
    const ipv4Regex = /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;

    // IPv6 regex (simplified - covers most common formats)
    const ipv6Regex = /^(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}$|^::1$|^::$/;

    // Check for IPv4-mapped IPv6 addresses (::ffff:192.168.1.1)
    const ipv4MappedRegex = /^::ffff:(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;

    return ipv4Regex.test(normalized) || ipv6Regex.test(ip) || ipv4MappedRegex.test(ip);
};

/**
 * Extract IP address from request, handling proxies correctly
 * SECURITY: Prioritizes req.ip (validated by Express) over headers (can be spoofed)
 * @param {Object} req - Express request object
 * @returns {string} - IP address (validated)
 */
const getClientIP = (req) => {
    let ip = null;

    // SECURITY: Prioritize req.ip when trust proxy is enabled
    // Express validates req.ip based on trust proxy settings, making it more secure
    if (req.ip && isValidIP(req.ip)) {
        ip = req.ip;
        logger.debug(`Using req.ip: ${ip}`);
        return ip;
    }

    // Check X-Real-IP header (set by trusted proxies like Nginx)
    // This is more reliable than X-Forwarded-For as it's set by the proxy, not the client
    if (req.headers["x-real-ip"]) {
        const realIP = req.headers["x-real-ip"].trim();
        if (isValidIP(realIP)) {
            ip = realIP;
            logger.debug(`Using X-Real-IP: ${ip}`);
            return ip;
        } else {
            logger.warn(`Invalid IP format in X-Real-IP header: ${realIP}`);
        }
    }

    // Check X-Forwarded-For header (when behind proxy)
    // SECURITY WARNING: This header can be spoofed by clients if proxy isn't configured correctly
    // Only use if trust proxy is enabled and we're behind a known proxy
    const forwarded = req.headers["x-forwarded-for"];
    if (forwarded) {
        // X-Forwarded-For can contain multiple IPs, take the first one (original client)
        const ips = forwarded.split(",").map(ip => ip.trim());
        const firstIP = ips[0];

        if (isValidIP(firstIP)) {
            // Only use if trust proxy is enabled (indicates we're behind a trusted proxy)
            if (req.app.get("trust proxy")) {
                ip = firstIP;
                logger.debug(`Using X-Forwarded-For (trust proxy enabled): ${ip}`);
                return ip;
            } else {
                logger.warn(`X-Forwarded-For header present but trust proxy not enabled. IP may be spoofed: ${firstIP}`);
            }
        } else {
            logger.warn(`Invalid IP format in X-Forwarded-For header: ${firstIP}`);
        }
    }

    // Fallback to connection remote address (most reliable, but may show proxy IP)
    const remoteAddr = req.connection?.remoteAddress || req.socket?.remoteAddress;
    if (remoteAddr) {
        // Remove IPv6 prefix if present (::ffff:192.168.1.1 -> 192.168.1.1)
        const cleanIP = remoteAddr.replace(/^::ffff:/, "");
        if (isValidIP(cleanIP)) {
            ip = cleanIP;
            logger.debug(`Using connection.remoteAddress: ${ip}`);
            return ip;
        }
    }

    // If no valid IP found, log warning and return 'unknown'
    logger.warn(`Could not extract valid IP address from request. Headers: ${JSON.stringify({
        "x-forwarded-for": req.headers["x-forwarded-for"],
        "x-real-ip": req.headers["x-real-ip"],
        "req.ip": req.ip,
        "remoteAddress": req.connection?.remoteAddress || req.socket?.remoteAddress
    })}`);

    return "unknown";
};

const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET) {
    throw new Error("🚫 JWT_SECRET is missing from environment variables! This is required for security.");
}

// Register user
export const registerUser = async (req, res) => {
    logger.info(`Attempting to register user with email: ${req.body.email}`);
    try {
        const { name, email, password } = req.body;

        const existingUser = await UserQuiz.findOne({ email: email.toLowerCase() });
        if (existingUser) {
            logger.warn(`Registration failed: User already exists with email: ${email}`);
            return sendValidationError(res, { email: "User already exists" }, "User already exists");
        }

        const salt = await bcrypt.genSalt(12); // Increased salt rounds for better security
        const hashedPassword = await bcrypt.hash(password, salt);

        // ✅ Extract IP address during registration (with validation)
        const rawIP = getClientIP(req);
        const clientIP = normalizeIP(rawIP); // Normalize IPv6 loopback to IPv4
        const userAgent = req.headers["user-agent"] || "unknown";

        const newUser = new UserQuiz({
            name: name.trim(),
            email: email.toLowerCase().trim(),
            password: hashedPassword
        });

        // SECURITY: Save IP address if valid (not 'unknown' or invalid format)
        if (clientIP && clientIP !== "unknown" && isValidIP(clientIP)) {
            newUser.lastLoginIP = clientIP;

            // Initialize login IP history with registration IP
            newUser.loginIPHistory = [{
                ip: clientIP,
                loginDate: new Date(),
                userAgent: userAgent
            }];

            logger.info(`Saved IP address ${clientIP}${rawIP !== clientIP ? ` (normalized from ${rawIP})` : ""} for registration for user ${newUser._id} (${email})`);
        } else {
            logger.warn(`Invalid or unknown IP address detected for registration: ${clientIP} (raw: ${rawIP}, email: ${email})`);
            newUser.lastLoginIP = "unknown";
        }

        await newUser.save();

        logger.info(`User registered successfully with email: ${email}`);
        return sendCreated(res, { userId: newUser._id }, "User registered successfully!");
    } catch (error) {
        logger.error({ message: "Error during user registration", error: error.message, stack: error.stack });
        throw new AppError("Internal Server Error", 500);
    }
};

// Login user
export const loginUser = async (req, res) => {
    logger.info(`Attempting to login user with email: ${req.body.email}`);
    try {
        const { email, password } = req.body;
        const user = await UserQuiz.findOne({ email });
        if (!user) {
            logger.warn(`Login failed: User not found with email: ${email}`);
            return sendNotFound(res, "User");
        }

        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) {
            logger.warn(`Login failed: Invalid credentials for email: ${email}`);
            return sendUnauthorized(res, "Invalid credentials");
        }

        // ✅ Check daily login streak
        const today = new Date();
        const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
        const lastLogin = user.lastLogin ? new Date(user.lastLogin) : null;
        const lastLoginMidnight = lastLogin ? new Date(lastLogin.getFullYear(), lastLogin.getMonth(), lastLogin.getDate()) : null;

        // ✅ Save IP address on EVERY login (with validation)
        // This tracks IP changes even within the same day (VPN changes, mobile network switches, etc.)
        const rawIP = getClientIP(req);
        const clientIP = normalizeIP(rawIP); // Normalize IPv6 loopback to IPv4
        const userAgent = req.headers["user-agent"] || "unknown";

        // SECURITY: Only save if IP is valid (not 'unknown' or invalid format)
        if (clientIP && clientIP !== "unknown" && isValidIP(clientIP)) {
            // Initialize loginIPHistory if it doesn't exist
            if (!user.loginIPHistory) {
                user.loginIPHistory = [];
            }

            // Get the last login IP from history (if exists)
            const lastLoginEntry = user.loginIPHistory[user.loginIPHistory.length - 1];
            const lastLoginIP = lastLoginEntry?.ip;
            const lastLoginDate = lastLoginEntry?.loginDate ? new Date(lastLoginEntry.loginDate) : null;
            const lastLoginMidnight = lastLoginDate ? new Date(lastLoginDate.getFullYear(), lastLoginDate.getMonth(), lastLoginDate.getDate()) : null;

            // Only add to history if:
            // 1. It's a new day (different from last login day), OR
            // 2. IP has changed from last login (even on same day - important for security)
            const shouldAddToHistory = !lastLoginMidnight ||
                                       todayMidnight.getTime() !== lastLoginMidnight.getTime() ||
                                       (lastLoginIP && lastLoginIP !== clientIP);

            // Always update lastLoginIP (current IP)
            user.lastLoginIP = clientIP;

            if (shouldAddToHistory) {
                // Add to login IP history (keep last 10 logins)
                user.loginIPHistory.push({
                    ip: clientIP,
                    loginDate: new Date(),
                    userAgent: userAgent
                });

                // Keep only last 10 login IPs for security tracking
                if (user.loginIPHistory.length > 10) {
                    user.loginIPHistory = user.loginIPHistory.slice(-10);
                }

                logger.info(`Saved IP address ${clientIP}${rawIP !== clientIP ? ` (normalized from ${rawIP})` : ""} for login for user ${user._id} (${email})`);

                // SECURITY: Check for suspicious IP changes (different IP from last login)
                if (user.loginIPHistory.length > 1) {
                    const previousIP = user.loginIPHistory[user.loginIPHistory.length - 2]?.ip;
                    if (previousIP && previousIP !== clientIP && previousIP !== "unknown") {
                        logger.info(`IP address changed for user ${user._id}: ${previousIP} -> ${clientIP}`);
                    }
                }
            } else {
                // Same IP, same day - just update lastLoginIP, don't add to history
                logger.debug(`Same IP (${clientIP}) on same day for user ${user._id} - skipping history entry`);
            }
        } else {
            logger.warn(`Invalid or unknown IP address detected for login: ${clientIP} (raw: ${rawIP}, user: ${user._id}, email: ${email})`);
            // Still save as 'unknown' for tracking purposes
            user.lastLoginIP = "unknown";
        }

        // Check if this is a new day (different from last login day)
        const isNewDay = !lastLoginMidnight || todayMidnight.getTime() !== lastLoginMidnight.getTime();

        if (isNewDay) {
            // Check if it's consecutive day for streak
            const oneDayAgo = new Date(todayMidnight.getTime() - 24 * 60 * 60 * 1000);

            if (lastLoginMidnight && lastLoginMidnight.getTime() === oneDayAgo.getTime()) {
                // Continued streak
                user.loginStreak += 1;
            } else {
                // Reset streak or first login
                user.loginStreak = 1;
            }

            user.lastLogin = new Date();

            // ✅ Award XP bonus (only on new day)
            const loginBonusXP = 50;
            user.xp += loginBonusXP;
            user.totalXP = (user.totalXP || 0) + loginBonusXP;
            await new XPLog({ user: user._id, xp: loginBonusXP, source: "login" }).save();

            // ✅ Level-up logic (keep total XP, only subtract current level XP)
            let currentLevelXP = user.xp;
            let xpForNext = user.level * 100;
            while (currentLevelXP >= xpForNext) {
                currentLevelXP -= xpForNext;
                user.level += 1;
                xpForNext = user.level * 100;
                unlockThemesForLevel(user);
            }
            user.xp = currentLevelXP; // Set remaining XP for current level
        } else {
            // Update lastLogin timestamp even if same day (for accurate tracking)
            user.lastLogin = new Date();
        }

        // ≫≫ THEME UNLOCKING ≪≪
        unlockThemesForLevel(user);

        // ✅ Update online status and last seen on login
        user.isOnline = true;
        user.lastSeen = new Date();

        await user.save();

        // ✅ Generate token
        const token = jwt.sign(
            { id: user._id, email: user.email, role: user.role },
            JWT_SECRET,
            { expiresIn: "1h" }
        );

        logger.info(`User logged in successfully: ${email} from IP: ${getClientIP(req)}`);
        // ✅ Return user with XP, level, streak
        return sendSuccess(res, {
            token,
            user: {
                _id: user._id,
                name: user.name,
                email: user.email,
                role: user.role,
                xp: user.xp || 0,
                level: user.level || 0,
                loginStreak: user.loginStreak || 0,
                quizStreak: user.quizStreak || 0,
                badges: user.badges || [],
                unlockedThemes: user.unlockedThemes || [],
                selectedTheme: user.selectedTheme || "Default",
                customThemes: user.customThemes || [],
                isOnline: user.isOnline || false,
                lastSeen: user.lastSeen || new Date(),
            },
        }, "Login successful");
    } catch (error) {
        logger.error({ message: "Error during user login", error: error.message, stack: error.stack });
        throw new AppError("Server Error", 500);
    }
};


// Get all users (admin-only)
export const getAllUsers = async (req, res) => {
    logger.info("Fetching all users");
    try {
        const users = await UserQuiz.find().select("-password -lastLoginIP -loginIPHistory");
        logger.info(`Successfully fetched ${users.length} users`);
        return sendSuccess(res, users, "Users fetched successfully");
    } catch (error) {
        logger.error({ message: "Error fetching all users", error: error.message, stack: error.stack });
        throw new AppError("Server Error", 500);
    }
};

export const updateUserRole = async (req, res) => {
    logger.info(`Updating role for user ${req.body.userId} to ${req.body.role}`);
    try {
        const { userId, role } = req.body;
        if (!["user", "premium", "admin"].includes(role)) {
            return sendValidationError(res, { role: "Unknown role" }, "Unknown role");
        }
        // Members may only switch their own plan between user and premium; everything else is an admin action.
        if (req.user.role !== "admin" && (String(userId) !== String(req.user.id) || role === "admin")) {
            logger.warn({ message: "Blocked role change", userId: req.user.id, target: userId, role });
            return sendError(res, "Access denied.", 403);
        }
        const user = await UserQuiz.findById(userId);

        if (!user) {
            logger.warn(`User not found: ${userId} when updating role`);
            return sendNotFound(res, "User");
        }
        user.role = role;
        await user.save();
        // Issue new token with updated role
        const token = jwt.sign(
            { id: user._id, email: user.email, role: user.role },
            JWT_SECRET,
            { expiresIn: "1h" }
        );

        logger.info(`Successfully updated role for user ${userId} to ${role}`);
        return sendSuccess(res, {
            token, // ✅ must be this
            user: {
                _id: user._id,
                name: user.name,
                email: user.email,
                role: user.role,
            },
        }, `Role updated to ${role}`);
    }catch (error) {
        logger.error({ message: `Error updating role for user ${req.body.userId}`, error: error.message, stack: error.stack });
        throw new AppError("Internal Server Error", 500);
    }
};

// Logout user
export const logoutUser = async (req, res) => {
    logger.info(`User ${req.user?.id} attempting to logout`);
    try {
        if (!req.user?.id) {
            logger.warn("Logout attempted without valid user ID");
            return sendUnauthorized(res, "Not authenticated");
        }

        const user = await UserQuiz.findById(req.user.id);
        if (!user) {
            logger.warn(`User not found for logout: ${req.user.id}`);
            return sendNotFound(res, "User");
        }

        // ✅ Update online status and last seen on logout
        user.isOnline = false;
        user.lastSeen = new Date();
        await user.save();

        logger.info(`User ${req.user.id} logged out successfully`);
        return sendSuccess(res, { lastSeen: user.lastSeen }, "Logout successful");
    } catch (error) {
        logger.error({ message: "Error during logout", error: error.message, stack: error.stack });
        throw new AppError("Server error", 500);
    }
};

// ✅ Update selected theme
export const updateUserTheme = async (req, res) => {
    logger.info(`Updating theme for user ${req.params.id} to ${req.body.theme}`);
    try {
        const { id } = req.params;
        const { theme } = req.body;

        const user = await UserQuiz.findById(id);
        if (!user) {
            logger.warn(`User not found: ${id} when updating theme`);
            return sendNotFound(res, "User");
        }

        // Validate theme name and check if unlocked
        const validThemes = ["Default", "Light", "Dark", "Galaxy", "Forest", "Sunset", "Neon",
            "material-light", "material-dark", "dracula", "nord", "solarized-light", "solarized-dark",
            "monokai", "one-dark", "gruvbox-dark", "gruvbox-light", "oceanic", "synthwave",
            "night-owl", "tokyo-night", "ayu-light", "catppuccin-mocha", "catppuccin-latte",
            "rose-pine", "everforest", "kanagawa", "github-dark", "github-light"];

        if (!validThemes.includes(theme)) {
            logger.warn(`User ${id} attempted to set invalid theme: ${theme}`);
            return sendValidationError(res, { theme: "Invalid theme name" }, "Invalid theme name");
        }

        // Allow "Default" theme without validation, validate others
        if (theme !== "Default" && !user.unlockedThemes.includes(theme)) {
            logger.warn(`User ${id} attempted to set theme to ${theme} which is not unlocked. User level: ${user.level}, Unlocked themes: ${user.unlockedThemes.join(", ")}`);
            return sendError(res, "Theme not unlocked yet. Level up to unlock more themes!", 403);
        }

        user.selectedTheme = theme;
        await user.save();

        logger.info(`Successfully updated theme for user ${id} to ${theme}`);
        return sendSuccess(res, { selectedTheme: user.selectedTheme }, "Theme updated");
    } catch (err) {
        logger.error({ message: `Error updating theme for user ${req.params.id}`, error: err.message, stack: err.stack });
        throw new AppError("Error updating theme", 500);
    }
};

// ✅ Save custom theme
export const saveCustomTheme = async (req, res) => {
    try {
        const { id } = req.params;
        const { name, themeData } = req.body;

        if (!name || !themeData) {
            return sendValidationError(res, { name: "Theme name and data are required" }, "Theme name and data are required");
        }

        // Validate theme name
        if (typeof name !== "string" || name.trim().length === 0) {
            return sendValidationError(res, { name: "Theme name must be a non-empty string" }, "Theme name must be a non-empty string");
        }

        if (name.trim().length > 50) {
            return sendValidationError(res, { name: "Theme name must be 50 characters or less" }, "Theme name must be 50 characters or less");
        }

        // Validate themeData is an object
        if (typeof themeData !== "object" || themeData === null || Array.isArray(themeData)) {
            return sendValidationError(res, { themeData: "Theme data must be an object" }, "Theme data must be an object");
        }

        // Validate required theme properties (core colors only)
        const requiredProps = ["accent", "accent2", "bgDark", "bgSecondary", "textColor", "textLight"];
        const missingProps = requiredProps.filter(prop => !themeData[prop]);
        if (missingProps.length > 0) {
            return sendValidationError(res, {
                themeData: `Missing required theme properties: ${missingProps.join(", ")}`
            }, `Missing required theme properties: ${missingProps.join(", ")}`);
        }

        // Set defaults for optional properties if not provided
        const defaultThemeData = {
            bgTertiary: "#1a2332",
            cardBg: "rgba(26, 35, 50, 0.85)",
            cardBgGlass: "rgba(255, 255, 255, 0.03)",
            cardBorder: "rgba(255, 255, 255, 0.08)",
            textMuted: "#94a3b8",
            textDisabled: "#64748b",
            accentLight: "rgba(99, 102, 241, 0.15)",
            accentHover: "#5855eb",
            success: "#10b981",
            successLight: "rgba(16, 185, 129, 0.15)",
            warning: "#f59e0b",
            warningLight: "rgba(245, 158, 11, 0.15)",
            danger: "#ef4444",
            dangerLight: "rgba(239, 68, 68, 0.15)",
            info: "#06b6d4",
            infoLight: "rgba(6, 182, 212, 0.15)",
            borderColor: "rgba(255, 255, 255, 0.1)",
            borderFocus: themeData.accent || "#6366f1",
            glassBg: "rgba(255, 255, 255, 0.05)",
            glassBorder: "rgba(255, 255, 255, 0.1)",
            shadow: "rgba(0, 0, 0, 0.4)",
            colorSidebarGradientStart: themeData.bgDark || "#0a0e1a",
            colorSidebarGradientEnd: themeData.bgSecondary || "#141b2e",
            colorScrollbarThumb: themeData.accent || "#6366f1",
            colorScrollbarTrack: themeData.bgSecondary || "#141b2e",
            colorSidebarShadow: "rgba(0, 0, 0, 0.25)",
            colorLogoutBg: themeData.danger || "#ef4444",
            colorLogoutHoverBg: "#dc2626",
            colorLogoutText: "#ffffff",
            colorToggleBg: "rgba(255, 255, 255, 0.05)",
            colorToggleHoverBg: themeData.accentLight || "rgba(99, 102, 241, 0.15)",
            colorToggleText: "#ffffff",
            colorCloseBtn: themeData.textColor || "#f1f5f9",
            colorCloseBtnHover: themeData.danger || "#ef4444",
            borderRadius: "1rem",
            shadowIntensity: "medium"
        };

        // Merge provided theme data with defaults
        const finalThemeData = { ...defaultThemeData, ...themeData };

        const user = await UserQuiz.findById(id);
        if (!user) {
            return sendNotFound(res, "User");
        }

        // Calculate max custom themes allowed (1 per 5 levels)
        const maxCustomThemes = Math.floor(user.level / 5);
        const currentCustomThemes = user.customThemes || [];

        if (currentCustomThemes.length >= maxCustomThemes) {
            return sendError(res, `You can only create ${maxCustomThemes} custom theme(s) at Level ${user.level}. Level up to create more! (1 custom theme per 5 levels)`, 403);
        }

        // Check if name already exists
        const nameExists = currentCustomThemes.some(theme => theme.name.toLowerCase() === name.toLowerCase());
        if (nameExists) {
            return sendValidationError(res, { name: "A custom theme with this name already exists" }, "A custom theme with this name already exists");
        }

        // Save custom theme
        user.customThemes.push({
            name: name.trim(),
            themeData: finalThemeData,
            levelCreated: user.level
        });

        await user.save();

        logger.info(`User ${id} saved custom theme "${name}" at level ${user.level}`);
        return sendSuccess(res, {
            customTheme: user.customThemes[user.customThemes.length - 1],
            maxCustomThemes,
            currentCount: user.customThemes.length
        }, "Custom theme saved successfully");
    } catch (err) {
        logger.error({ message: `Error saving custom theme for user ${req.params.id}`, error: err.message, stack: err.stack });
        throw new AppError("Error saving custom theme", 500);
    }
};

// ✅ Get user's custom themes
export const getCustomThemes = async (req, res) => {
    try {
        const { id } = req.params;
        const user = await UserQuiz.findById(id).select("customThemes level");

        if (!user) {
            return sendNotFound(res, "User");
        }

        const maxCustomThemes = Math.floor(user.level / 5);
        const currentCustomThemes = user.customThemes || [];

        return sendSuccess(res, {
            customThemes: currentCustomThemes,
            maxCustomThemes,
            currentCount: currentCustomThemes.length,
            canCreateMore: currentCustomThemes.length < maxCustomThemes
        }, "Custom themes fetched successfully");
    } catch (err) {
        logger.error({ message: `Error fetching custom themes for user ${req.params.id}`, error: err.message, stack: err.stack });
        throw new AppError("Error fetching custom themes", 500);
    }
};

// ✅ Delete custom theme
export const deleteCustomTheme = async (req, res) => {
    try {
        const { id } = req.params;
        const { themeId } = req.body;

        if (!themeId) {
            return sendValidationError(res, { themeId: "Theme ID is required" }, "Theme ID is required");
        }

        // Validate ObjectId format
        if (!mongoose.Types.ObjectId.isValid(themeId)) {
            return sendValidationError(res, { themeId: "Invalid theme ID format" }, "Invalid theme ID format");
        }

        const user = await UserQuiz.findById(id);
        if (!user) {
            return sendNotFound(res, "User");
        }

        const themeIndex = user.customThemes.findIndex(theme => theme._id.toString() === themeId);
        if (themeIndex === -1) {
            return sendNotFound(res, "Custom theme");
        }

        user.customThemes.splice(themeIndex, 1);
        await user.save();

        logger.info(`User ${id} deleted custom theme ${themeId}`);
        return sendSuccess(res, {
            remainingThemes: user.customThemes.length,
            maxCustomThemes: Math.floor(user.level / 5)
        }, "Custom theme deleted successfully");
    } catch (err) {
        logger.error({ message: `Error deleting custom theme for user ${req.params.id}`, error: err.message, stack: err.stack });
        throw new AppError("Error deleting custom theme", 500);
    }
};

// ✅ Bookmark a quiz
export const bookmarkQuiz = async (req, res) => {
    try {
        const userId = req.user.id;
        const { quizId } = req.body;

        if (!quizId) {
            return sendValidationError(res, { quizId: "Quiz ID is required" }, "Quiz ID is required");
        }

        if (!mongoose.Types.ObjectId.isValid(quizId)) {
            return sendValidationError(res, { quizId: "Invalid quiz ID format" }, "Invalid quiz ID format");
        }

        const user = await UserQuiz.findById(userId);
        if (!user) {
            return sendNotFound(res, "User");
        }

        // Check if already bookmarked
        const existingBookmark = user.bookmarkedQuizzes.find(
            bookmark => bookmark.quizId.toString() === quizId
        );

        if (existingBookmark) {
            return sendValidationError(res, { quizId: "Quiz already bookmarked" }, "Quiz already bookmarked");
        }

        // Add bookmark
        user.bookmarkedQuizzes.push({
            quizId: quizId,
            bookmarkedAt: new Date()
        });

        await user.save();

        // ✅ Create bookmark activity
        try {
            const { createActivity } = await import("../controllers/activityController.js");
            const quiz = await Quiz.findById(quizId).select("title").lean();
            await createActivity(userId, "bookmark_added", {
                quizId,
                quizName: quiz?.title || "Quiz"
            });
        } catch (error) {
            logger.error({ message: "Error creating bookmark activity", error: error.message });
        }

        logger.info(`User ${userId} bookmarked quiz ${quizId}`);
        return sendSuccess(res, {
            bookmarkedQuizzes: user.bookmarkedQuizzes
        }, "Quiz bookmarked successfully");
    } catch (err) {
        logger.error({ message: `Error bookmarking quiz for user ${req.user.id}`, error: err.message, stack: err.stack });
        throw new AppError("Error bookmarking quiz", 500);
    }
};

// ✅ Remove bookmark
export const removeBookmark = async (req, res) => {
    try {
        const userId = req.user.id;
        const { quizId } = req.body;

        if (!quizId) {
            return sendValidationError(res, { quizId: "Quiz ID is required" }, "Quiz ID is required");
        }

        if (!mongoose.Types.ObjectId.isValid(quizId)) {
            return sendValidationError(res, { quizId: "Invalid quiz ID format" }, "Invalid quiz ID format");
        }

        const user = await UserQuiz.findById(userId);
        if (!user) {
            return sendNotFound(res, "User");
        }

        const bookmarkIndex = user.bookmarkedQuizzes.findIndex(
            bookmark => bookmark.quizId.toString() === quizId
        );

        if (bookmarkIndex === -1) {
            return sendNotFound(res, "Bookmark");
        }

        user.bookmarkedQuizzes.splice(bookmarkIndex, 1);
        await user.save();

        logger.info(`User ${userId} removed bookmark for quiz ${quizId}`);
        return sendSuccess(res, {
            bookmarkedQuizzes: user.bookmarkedQuizzes
        }, "Bookmark removed successfully");
    } catch (err) {
        logger.error({ message: `Error removing bookmark for user ${req.user.id}`, error: err.message, stack: err.stack });
        throw new AppError("Error removing bookmark", 500);
    }
};

// ✅ Get bookmarked quizzes
export const getBookmarkedQuizzes = async (req, res) => {
    try {
        const userId = req.user?.id;

        if (!userId) {
            logger.error("No user ID in request");
            return sendUnauthorized(res, "Unauthorized");
        }

        if (!mongoose.Types.ObjectId.isValid(userId)) {
            logger.error(`Invalid user ID format: ${userId}`);
            return sendValidationError(res, { userId: "Invalid user ID format" }, "Invalid user ID format");
        }

        const user = await UserQuiz.findById(userId).select("bookmarkedQuizzes");

        if (!user) {
            return sendNotFound(res, "User");
        }

        // If no bookmarks, return empty array
        if (!user.bookmarkedQuizzes || !Array.isArray(user.bookmarkedQuizzes) || user.bookmarkedQuizzes.length === 0) {
            return sendSuccess(res, {
                bookmarkedQuizzes: [],
                count: 0
            }, "Bookmarked quizzes fetched successfully");
        }

        // Populate quiz data for each bookmark
        const populatedBookmarks = await Promise.all(
            user.bookmarkedQuizzes.map(async (bookmark) => {
                try {
                    // Validate bookmark structure
                    if (!bookmark || !bookmark.quizId) {
                        logger.warn(`Invalid bookmark structure: ${JSON.stringify(bookmark)}`);
                        return null;
                    }

                    // Handle both ObjectId and string quizId
                    let quizIdValue = bookmark.quizId;

                    // If quizId is an object with _id, extract it
                    if (quizIdValue && typeof quizIdValue === "object" && quizIdValue._id) {
                        quizIdValue = quizIdValue._id;
                    }

                    // Convert to string for validation
                    const quizIdString = quizIdValue?.toString() || quizIdValue;

                    // Check if quizId is valid ObjectId
                    if (!quizIdString || !mongoose.Types.ObjectId.isValid(quizIdString)) {
                        logger.warn(`Invalid quizId in bookmark: ${quizIdString}`);
                        return null;
                    }

                    // Convert to ObjectId for query
                    const quizObjectId = new mongoose.Types.ObjectId(quizIdString);
                    const quiz = await Quiz.findById(quizObjectId).lean();

                    if (!quiz) {
                        logger.debug(`Quiz ${quizIdString} not found (may have been deleted)`);
                        return null; // Quiz was deleted
                    }

                    return {
                        _id: bookmark._id,
                        quizId: {
                            _id: quiz._id.toString(),
                            title: quiz.title,
                            category: quiz.category,
                            duration: quiz.duration,
                            totalMarks: quiz.totalMarks,
                            questions: quiz.questions?.length || 0
                        },
                        bookmarkedAt: bookmark.bookmarkedAt
                    };
                } catch (populateError) {
                    logger.warn(`Error populating quiz for bookmark ${bookmark?._id || "unknown"}: ${populateError.message}`);
                    return null; // Skip invalid bookmarks
                }
            })
        );

        // Filter out null values (deleted quizzes or invalid bookmarks)
        const validBookmarks = populatedBookmarks.filter(bookmark => bookmark !== null);

        logger.info(`User ${userId} fetched ${validBookmarks.length} bookmarked quizzes`);
        return sendSuccess(res, {
            bookmarkedQuizzes: validBookmarks,
            count: validBookmarks.length
        }, "Bookmarked quizzes fetched successfully");
    } catch (err) {
        logger.error({
            message: `Error fetching bookmarked quizzes for user ${req.user?.id || "unknown"}`,
            error: err.message,
            stack: err.stack,
            userId: req.user?.id,
            url: req.url,
            method: req.method
        });
        throw new AppError("Error fetching bookmarked quizzes", 500);
    }
};

// ✅ Get full user profile with stats
export const getUserProfile = async (req, res) => {
    try {
        const userId = req.user.id;

        // Set cache-control headers to prevent browser caching
        res.set({
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Pragma": "no-cache",
            "Expires": "0",
            "ETag": `"${Date.now()}-${Math.random().toString(36).substring(7)}"`
        });

        const user = await UserQuiz.findById(userId)
            .select("-password")
            .lean();

        if (!user) {
            return sendNotFound(res, "User");
        }

        // Get additional stats
        const Report = (await import("../models/Report.js")).default;
        const Quiz = (await import("../models/Quiz.js")).default;

        const [totalQuizzes, completedQuizzes, reports] = await Promise.all([
            Quiz.countDocuments({}),
            Report.countDocuments({ user: new mongoose.Types.ObjectId(userId) }),
            Report.find({ user: new mongoose.Types.ObjectId(userId) })
                .select("score total")
                .lean()
        ]);

        const averageScore = reports.length > 0
            ? reports.reduce((sum, r) => sum + (r.score / r.total), 0) / reports.length
            : 0;

        const profile = {
            ...user,
            stats: {
                totalQuizzes,
                completedQuizzes,
                averageScore: Math.round(averageScore * 100) / 100,
                totalXP: user.xp || 0,
                level: user.level || 1,
                loginStreak: user.loginStreak || 0,
                quizStreak: user.quizStreak || 0,
                badges: user.badges?.length || 0
            }
        };

        logger.info(`User ${userId} fetched profile`);
        return sendSuccess(res, { profile }, "Profile fetched successfully");

    } catch (error) {
        logger.error({ message: `Error fetching profile for user ${req.user.id}`, error: error.message, stack: error.stack });
        throw new AppError("Error fetching profile", 500);
    }
};

// ✅ Update user profile
export const updateUserProfile = async (req, res) => {
    try {
        const userId = req.user.id;
        const { name, bio, avatarUrl } = req.body;

        const user = await UserQuiz.findById(userId);
        if (!user) {
            return sendNotFound(res, "User");
        }

        if (name && name.trim()) {
            user.name = name.trim();
        }

        // Add bio and avatarUrl to user if they don't exist in schema
        // For now, we'll store them in a custom field or extend the schema
        if (bio !== undefined) {
            user.bio = bio;
        }

        if (avatarUrl !== undefined) {
            user.avatarUrl = avatarUrl;
        }

        await user.save();

        logger.info(`User ${userId} updated profile`);
        return sendSuccess(res, {
            user: {
                _id: user._id,
                name: user.name,
                email: user.email,
                bio: user.bio,
                avatarUrl: user.avatarUrl
            }
        }, "Profile updated successfully");

    } catch (error) {
        logger.error({ message: `Error updating profile for user ${req.user.id}`, error: error.message, stack: error.stack });
        throw new AppError("Error updating profile", 500);
    }
};

// ✅ Update user preferences (manual update from profile page)
export const updateUserPreferences = async (req, res) => {
    try {
        const userId = req.user.id;
        const { preferredDifficulty, studyTime, favoriteCategories } = req.body;

        const user = await UserQuiz.findById(userId);
        if (!user) {
            return sendNotFound(res, "User");
        }

        // Initialize preferences if they don't exist
        if (!user.preferences) {
            user.preferences = {
                favoriteCategories: [],
                preferredDifficulty: "medium",
                studyTime: "afternoon",
                weakAreas: [],
                strongAreas: []
            };
        }

        // Update preferences
        if (preferredDifficulty !== undefined && ["easy", "medium", "hard"].includes(preferredDifficulty)) {
            user.preferences.preferredDifficulty = preferredDifficulty;
        }
        if (studyTime !== undefined && ["morning", "afternoon", "evening", "night"].includes(studyTime)) {
            user.preferences.studyTime = studyTime;
        }
        if (favoriteCategories !== undefined && Array.isArray(favoriteCategories)) {
            user.preferences.favoriteCategories = favoriteCategories;
        }

        await user.save();

        logger.info(`User ${userId} updated preferences manually`);
        return sendSuccess(res, {
            preferences: user.preferences
        }, "Preferences updated successfully");

    } catch (error) {
        logger.error({ message: `Error updating preferences for user ${req.user.id}`, error: error.message, stack: error.stack });
        throw new AppError("Error updating preferences", 500);
    }
};

// ✅ Update privacy settings
export const updatePrivacySettings = async (req, res) => {
    try {
        const userId = req.user.id;
        const { profileVisibility, showOnlineStatus, allowFriendRequests, showProgressToFriends } = req.body;

        const user = await UserQuiz.findById(userId);
        if (!user) {
            return sendNotFound(res, "User");
        }

        if (!user.social) {
            user.social = {};
        }
        if (!user.social.privacy) {
            user.social.privacy = {};
        }

        if (profileVisibility !== undefined) {
            user.social.privacy.profileVisibility = profileVisibility;
        }
        if (showOnlineStatus !== undefined) {
            user.social.privacy.showOnlineStatus = showOnlineStatus;
        }
        if (allowFriendRequests !== undefined) {
            user.social.privacy.allowFriendRequests = allowFriendRequests;
        }
        if (showProgressToFriends !== undefined) {
            user.social.privacy.showProgressToFriends = showProgressToFriends;
        }

        await user.save();

        logger.info(`User ${userId} updated privacy settings`);
        return sendSuccess(res, {
            privacy: user.social.privacy
        }, "Privacy settings updated successfully");

    } catch (error) {
        logger.error({ message: `Error updating privacy settings for user ${req.user.id}`, error: error.message, stack: error.stack });
        throw new AppError("Error updating privacy settings", 500);
    }
};

// ✅ Change password
export const changePassword = async (req, res) => {
    try {
        const userId = req.user.id;
        const { currentPassword, newPassword } = req.body;

        if (!currentPassword || !newPassword) {
            return sendValidationError(res, {
                currentPassword: currentPassword ? undefined : "Current password is required",
                newPassword: newPassword ? undefined : "New password is required"
            }, "Both current and new passwords are required");
        }

        if (newPassword.length < 6) {
            return sendValidationError(res, {
                newPassword: "Password must be at least 6 characters"
            }, "Password must be at least 6 characters");
        }

        const user = await UserQuiz.findById(userId);
        if (!user) {
            return sendNotFound(res, "User");
        }

        if (!user.password) {
            return sendValidationError(res, {
                currentPassword: "No password set for this account"
            }, "No password set for this account");
        }

        // Verify current password
        const isMatch = await bcrypt.compare(currentPassword, user.password);
        if (!isMatch) {
            return sendValidationError(res, {
                currentPassword: "Current password is incorrect"
            }, "Current password is incorrect");
        }

        // Hash new password
        const salt = await bcrypt.genSalt(10);
        user.password = await bcrypt.hash(newPassword, salt);

        await user.save();

        logger.info(`User ${userId} changed password`);
        return sendSuccess(res, {}, "Password changed successfully");

    } catch (error) {
        logger.error({ message: `Error changing password for user ${req.user.id}`, error: error.message, stack: error.stack });
        throw new AppError("Error changing password", 500);
    }
};

// ✅ Delete account (soft delete)
export const deleteAccount = async (req, res) => {
    try {
        const userId = req.user.id;
        const { password } = req.body;

        const user = await UserQuiz.findById(userId);
        if (!user) {
            return sendNotFound(res, "User");
        }

        // Verify password if account has one
        if (user.password) {
            if (!password) {
                return sendValidationError(res, {
                    password: "Password is required to delete account"
                }, "Password is required to delete account");
            }

            const isMatch = await bcrypt.compare(password, user.password);
            if (!isMatch) {
                return sendValidationError(res, {
                    password: "Password is incorrect"
                }, "Password is incorrect");
            }
        }

        // Soft delete: Mark account as deleted
        user.email = `deleted_${Date.now()}_${user.email}`;
        user.name = "Deleted User";
        user.isDeleted = true;
        user.deletedAt = new Date();

        await user.save();

        logger.info(`User ${userId} deleted account`);
        return sendSuccess(res, {}, "Account deleted successfully");

    } catch (error) {
        logger.error({ message: `Error deleting account for user ${req.user.id}`, error: error.message, stack: error.stack });
        throw new AppError("Error deleting account", 500);
    }
};
