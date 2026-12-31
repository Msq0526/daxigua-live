import type React from "react";
import { lazy, Suspense, useEffect, useState } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import AnnouncementModal from "./components/AnnouncementModal";
import CustomerServiceWidget from "./components/CustomerServiceWidget";
import Footer from "./components/Footer";
import TopBar from "./components/TopBar";
import { AuthProvider, useAuth } from "./context/AuthContext";
import { get } from "./lib/api";
import { getSocket } from "./lib/socket";
import Banned from "./pages/Banned";
import Maintenance from "./pages/Maintenance";
import NotFound from "./pages/NotFound";

const Home = lazy(() => import("./pages/Home"));
const Setup = lazy(() => import("./pages/Setup"));
const Profile = lazy(() => import("./pages/Profile"));
const Login = lazy(() => import("./pages/Login"));
const Register = lazy(() => import("./pages/Register"));
const Dashboard = lazy(() => import("./pages/Dashboard"));
const LiveList = lazy(() => import("./pages/LiveList"));
const Room = lazy(() => import("./pages/Room"));
const Recordings = lazy(() => import("./pages/Recordings"));
const DanmakuPopout = lazy(() => import("./pages/DanmakuPopout"));
const Recharge = lazy(() => import("./pages/Recharge"));
const UserProfile = lazy(() => import("./pages/UserProfile"));
const Moments = lazy(() => import("./pages/Moments"));
const Withdrawal = lazy(() => import("./pages/Withdrawal"));
const ExternalSources = lazy(() => import("./pages/ExternalSources"));
const Vod = lazy(() => import("./pages/Vod"));
const Rankings = lazy(() => import("./pages/Rankings"));
const Levels = lazy(() => import("./pages/Levels"));
const AppDownload = lazy(() => import("./pages/AppDownload"));
const TvChannels = lazy(() => import("./pages/TvChannels"));
const AdminLayout = lazy(() => import("./pages/admin/AdminLayout"));
const AdminOverview = lazy(() => import("./pages/admin/AdminOverview"));
const AdminUsers = lazy(() => import("./pages/admin/AdminUsers"));
const AdminInvites = lazy(() => import("./pages/admin/AdminInvites"));
const AdminRooms = lazy(() => import("./pages/admin/AdminRooms"));
const AdminWithdrawals = lazy(() => import("./pages/admin/AdminWithdrawals"));
const AdminOrders = lazy(() => import("./pages/admin/AdminOrders"));
const AdminRecordings = lazy(() => import("./pages/admin/AdminRecordings"));
const AdminPvRecordings = lazy(() => import("./pages/admin/AdminPvRecordings"));
const AdminRoles = lazy(() => import("./pages/admin/AdminRoles"));
const AdminBroadcastApps = lazy(() => import("./pages/admin/AdminBroadcastApps"));
const AdminAudit = lazy(() => import("./pages/admin/AdminAudit"));
const AdminModeration = lazy(
  () => import("./pages/admin/AdminAudit").then((m) => ({ default: m.AdminModeration })),
);
const AdminSettings = lazy(() => import("./pages/admin/AdminSettings"));
const AdminContentSources = lazy(() => import("./pages/admin/AdminContentSources"));
const AdminVideos = lazy(() => import("./pages/admin/AdminVideos"));

function Loading() {
  return <div className="empty container">加载中…</div>;
}

/**
 * /external 重定向守卫：免费直播源管理已并入 /admin/content。
 * 未登录 → 登录页（带回跳）；已登录但无 external_source 权限 → 保留原 403 页（ExternalSources 组件自渲染），
 * 避免把无权限用户也重定向进后台。
 */
function ExternalRouteGuard({ children }: { children: React.ReactElement }) {
  const { user, loading, hasUserPerm, isAdmin } = useAuth();
  if (loading) return <Loading />;
  if (!user) {
    return <Navigate to="/login?redirect=%2Fadmin%2Fcontent" replace />;
  }
  if (!isAdmin && !hasUserPerm("external_source")) {
    return <ExternalSources />;
  }
  return children;
}

interface Features {
  maintenanceEnabled: boolean;
  maintenanceMessage?: string;
  /** 影视库对不对用户开放（后台功能开关，默认关） */
  vodEnabled?: boolean;
}

function Shell() {
  const { user, loading, isAdmin, isSuperAdmin } = useAuth();
  const [features, setFeatures] = useState<Features | null>(null);
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null);

  useEffect(() => {
    get<Features>("/system/features").then(setFeatures).catch(() => undefined);
    get<{ needsSetup: boolean }>("/auth/setup-status")
      .then((r) => setNeedsSetup(r.needsSetup))
      .catch(() => setNeedsSetup(false));
  }, []);

  // 全站强制刷新（维护模式切换 / 管理员触发）：随机延迟 0.5~3.5s 防止刷新风暴
  useEffect(() => {
    const socket = getSocket();
    const onReload = () => {
      setTimeout(() => window.location.reload(), 500 + Math.random() * 3000);
    };
    socket.on("system.reload", onReload);
    return () => {
      socket.off("system.reload", onReload);
    };
  }, []);

  if (loading || needsSetup === null) {
    return <Loading />;
  }

  // 首次部署：先创建超级管理员
  if (needsSetup) {
    return (
      <Suspense fallback={<Loading />}>
        <Setup onDone={() => setNeedsSetup(false)} />
      </Suspense>
    );
  }

  if (user?.banned) {
    return <Banned />;
  }

  // 维护模式豁免：admin（isSuperAdmin）不受限；且 /login /register /admin 始终放行——
  // 否则管理员自己也会被困在维护页，无法登录去关掉维护开关
  const isAuthFreePath = ["/login", "/register", "/admin"].some((p) =>
    location.pathname === p || location.pathname.startsWith(p + "/"),
  );
  if (features?.maintenanceEnabled && !isAdmin && !isSuperAdmin && !isAuthFreePath) {
    return <Maintenance message={features.maintenanceMessage} />;
  }

  return (
    <>
      <TopBar />
      <CustomerServiceWidget />
      <AnnouncementModal />
      <Suspense fallback={<Loading />}>
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/login" element={<Login />} />
          <Route path="/register" element={<Register />} />
          <Route path="/profile" element={<Profile />} />
          <Route path="/dashboard" element={<Dashboard />} />
          <Route path="/live-list" element={<LiveList />} />
          <Route path="/rankings" element={<Rankings />} />
          <Route path="/levels" element={<Levels />} />
          <Route path="/app" element={<AppDownload />} />
          <Route path="/tv" element={<TvChannels />} />
          <Route path="/room/:roomId" element={<Room />} />
          <Route path="/room/:roomId/recordings" element={<Recordings />} />
          <Route path="/room/:roomId/danmaku-popout" element={<DanmakuPopout />} />
          <Route path="/user/:userId" element={<UserProfile />} />
          <Route path="/moments" element={<Moments />} />
          <Route path="/recharge" element={<Recharge />} />
          <Route path="/withdrawal" element={<Withdrawal />} />
          <Route
            path="/external"
            element={
              <ExternalRouteGuard>
                <Navigate to="/admin/content" replace />
              </ExternalRouteGuard>
            }
          />
          {/* 影视库关着时普通用户进不来（后台预览视频的管理员除外）：跳回直播广场 */}
          <Route
            path="/vod"
            element={
              features?.vodEnabled === true || isAdmin ? <Vod /> : <Navigate to="/live-list" replace />
            }
          />
          <Route path="/banned" element={<Banned />} />
          <Route path="/maintenance" element={<Maintenance />} />
          <Route path="/admin" element={<AdminLayout />}>
            <Route index element={<AdminOverview />} />
            <Route path="users" element={<AdminUsers />} />
            <Route path="roles" element={<AdminRoles />} />
            {/* 旧的「权限管理」页：账号级权限已取消，统一到「角色与权限」 */}
            <Route path="rbac" element={<Navigate to="/admin/roles" replace />} />
            <Route path="invites" element={<AdminInvites />} />
            <Route path="rooms" element={<AdminRooms />} />
            <Route path="withdrawals" element={<AdminWithdrawals />} />
            <Route path="orders" element={<AdminOrders />} />
            <Route path="recordings" element={<AdminRecordings />} />
            <Route path="pv-recordings" element={<AdminPvRecordings />} />
            <Route path="broadcast-apps" element={<AdminBroadcastApps />} />
            <Route path="moderation" element={<AdminModeration />} />
            <Route path="audit" element={<AdminAudit />} />
            <Route path="settings" element={<AdminSettings />} />
            <Route path="content" element={<AdminContentSources />} />
            <Route path="videos" element={<AdminVideos />} />
            {/* 旧链接兼容：/admin/vod 并入内容源管理页（重定向避免死链） */}
            <Route path="vod" element={<Navigate to="/admin/content" replace />} />
          </Route>
          <Route path="*" element={<NotFound />} />
        </Routes>
      </Suspense>
      <Footer />
    </>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <Shell />
    </AuthProvider>
  );
}
