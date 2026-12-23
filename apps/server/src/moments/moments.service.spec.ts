import { describe, expect, it } from "vitest";
import { MAX_IMAGE_SIZE, momentPostView, validateMomentImage } from "./moments.service";

const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(16, 0)]);
const JPG = Buffer.concat([Buffer.from("ffd8ff", "hex"), Buffer.alloc(16, 0)]);

describe("瓜友圈图片校验与展示投影", () => {
  it("校验合法 PNG / JPEG 魔数并返回扩展名", () => {
    expect(validateMomentImage({ mimetype: "image/png", size: PNG.length, buffer: PNG })).toBe("png");
    expect(validateMomentImage({ mimetype: "image/jpeg", size: JPG.length, buffer: JPG })).toBe("jpg");
  });

  it("拒绝非图片、伪造 MIME 与超限图片", () => {
    expect(() => validateMomentImage({ mimetype: "text/html", buffer: Buffer.from("hi") })).toThrow();
    expect(() =>
      validateMomentImage({ mimetype: "image/png", size: PNG.length, buffer: JPG }),
    ).toThrow();
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_SIZE)]);
    expect(() =>
      validateMomentImage({ mimetype: "image/png", size: big.length, buffer: big }),
    ).toThrow();
    expect(() => validateMomentImage(undefined)).toThrow();
  });

  it("momentPostView：图片按请求站点补全，管理员视图带用户名和审核字段", () => {
    const row = {
      id: "mom_1",
      user_id: "u_1",
      title: "测试标题",
      content: "hello",
      images_json: JSON.stringify(["/uploads-moments/a.png"]),
      status: "pending",
      reject_reason: "",
      created_at: 1000,
      updated_at: 1000,
      reviewed_by: null,
      reviewed_at: null,
      user_name: "小明",
      user_username: "ming",
      user_avatar: "",
      like_count: 2,
      comment_count: 3,
    };
    const publicView = momentPostView(row, "https://vip.example.com/", { liked: true });
    expect(publicView.images).toEqual(["https://vip.example.com/uploads-moments/a.png"]);
    expect(publicView.author).toEqual({ id: "u_1", name: "小明", avatarUrl: "" });
    expect(publicView.title).toBe("测试标题");
    expect(publicView.liked).toBe(true);
    expect(publicView.likeCount).toBe(2);
    expect(publicView.commentCount).toBe(3);
    expect((publicView.author as Record<string, unknown>).username).toBeUndefined();

    const adminView = momentPostView(row, "https://vip.example.com", { admin: true });
    expect((adminView.author as Record<string, unknown>).username).toBe("ming");
    expect(adminView.userId).toBe("u_1");
  });
});
