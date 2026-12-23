import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { fetchAdminTags, type TagRow } from "../../components/TagPicker";
import { useAuth } from "../../context/AuthContext";
import { hasAdminPerm } from "./permission-labels";
import VodUploadAuditPanel from "./VodUploadAuditPanel";
import VodUploadPanel from "./VodUploadPanel";

type TabKey = "videos" | "audit";

const TABS: { key: TabKey; label: string }[] = [
  { key: "videos", label: "视频列表" },
  { key: "audit", label: "上传历史" },
];

/**
 * 独立「视频库」页面（/admin/videos）：
 *   - 视频列表：上传、服务器本地导入、检索、查重清理、编辑、删除、详情时间线；
 *   - 上传历史：全站上传 / 处理 / 操作审计（有 content.audit 权限的账号也可查看，只读）。
 * 切到上传历史时视频列表只隐藏不卸载，正在上传的任务和队列不会中断。
 */
export default function AdminVideos() {
  const { user, isSuperAdmin } = useAuth();
  const [params, setParams] = useSearchParams();
  const canUpload = isSuperAdmin || hasAdminPerm(user?.permissions, "content.upload");
  const canAudit =
    canUpload || isSuperAdmin || hasAdminPerm(user?.permissions, "content.audit");
  const visibleTabs = TABS.filter((t) => (t.key === "videos" ? canUpload : canAudit));
  const wanted = params.get("tab");
  const tab: TabKey = visibleTabs.some((t) => t.key === wanted)
    ? (wanted as TabKey)
    : visibleTabs[0]?.key ?? "videos";

  // 打开过视频列表后常驻（隐藏而非卸载），上传任务不会因为切到上传历史而中断
  const [libraryVisited, setLibraryVisited] = useState(tab === "videos" && canUpload);
  useEffect(() => {
    if (tab === "videos") setLibraryVisited(true);
  }, [tab]);

  const setTab = (key: TabKey) => {
    setParams(key === "videos" ? {} : { tab: key }, { replace: true });
  };

  const [tags, setTags] = useState<TagRow[]>([]);
  const reloadTags = useCallback(() => {
    void fetchAdminTags().then(setTags);
  }, []);
  useEffect(() => {
    reloadTags();
  }, [reloadTags]);

  if (visibleTabs.length === 0) {
    return (
      <div className="status-page">
        <h2>没有访问视频库的权限</h2>
        <p className="muted">需要「上传视频 / 视频库」或「查看视频库上传历史 / 审计」权限</p>
      </div>
    );
  }

  return (
    <div>
      <div className="flex wrap between" style={{ gap: 10, alignItems: "center", marginBottom: 14 }}>
        <h2 style={{ margin: 0 }}>视频库</h2>
        {visibleTabs.length > 1 && (
          <div className="flex" style={{ gap: 8 }}>
            {visibleTabs.map((t) => (
              <button
                key={t.key}
                className={tab === t.key ? "btn btn-sm btn-primary" : "btn btn-sm"}
                data-testid={`vod-tab-${t.key}`}
                onClick={() => setTab(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {canUpload && libraryVisited && (
        <div style={{ display: tab === "videos" ? "block" : "none" }}>
          <VodUploadPanel tags={tags} onTagsChanged={reloadTags} />
        </div>
      )}
      {tab === "audit" && canAudit && <VodUploadAuditPanel />}
    </div>
  );
}
