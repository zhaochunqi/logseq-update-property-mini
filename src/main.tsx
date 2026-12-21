import "@logseq/libs";

import { format, parse, isValid } from "date-fns";

import "./index.css";
import { settingSchema } from "./libs/settings";
import { logseq as pluginInfo } from "../package.json";
import { englishSettingSchema } from "./libs/settings_en";
import {
	BlockEntity,
	IDatom,
	PageEntity,
	PageIdentity,
} from "@logseq/libs/dist/LSPlugin.user";

const pluginId = pluginInfo.id;
const GIT_LOCAL_DATE_FORMAT = "%Y-%m-%dT%H:%M:%S%z";

interface Settings {
	createTimePropertyName: string;
	updateTimePropertyName: string;
	useGitCreationTime: boolean;
	ignorePages: string;
	forceUpdateCreatedTime: boolean;
	checkOnPageLoad: boolean;
}

// 获取 git 文件创建时间，支持 .md -> .org 重命名场景
async function getGitFileCreationTime(fileId: number) {
	// 使用 :find ?file . 语法直接返回单一值
	const filePathResult = await logseq.DB.datascriptQuery(
		`[:find ?file . :where [?b :file/path ?file] [(== ?b ${fileId})]]`,
	);
	if (!filePathResult) throw new Error("file not found");

	const filePath = filePathResult;

	console.log(`[git-creation-time] 开始获取文件创建时间: ${filePath}`);

	// 并行收集所有可能的创建时间，最终取最早（最小）的那个。
	const timePromises: Promise<number | null>[] = [];

	// 策略1: 使用 --follow 追踪当前文件的完整重命名历史
	timePromises.push(
		tryGetGitCreationTimeWithFollow(filePath).then((t) => {
			if (t)
				console.log(`[git-creation-time] --follow 结果: ${formatLocalLogDate(t)}`);
			return t;
		}),
	);

	// 策略2: 如果当前文件是 .md，直接查找同路径下的 .org 文件的 git 历史
	if (/\.md$/i.test(filePath)) {
		const orgFilePath = filePath.replace(/\.md$/i, ".org");
		console.log(`[git-creation-time] 同时查找 .org 文件历史: ${orgFilePath}`);
		timePromises.push(
			tryGetGitCreationTimeWithFollow(orgFilePath).then((t) => {
				if (t)
					console.log(`[git-creation-time] .org 文件结果: ${formatLocalLogDate(t)}`);
				return t;
			}),
		);
	}

	// 策略3: 尝试通过 git log --follow 查找原始文件名，再尝试 .org 版本
	timePromises.push(
		tryGetOriginalFileName(filePath).then(async (originalName) => {
			if (originalName && originalName !== filePath) {
				console.log(`[git-creation-time] 发现原始文件名: ${originalName}`);
				let orgOriginalPath = originalName;
				if (/\.md$/i.test(originalName)) {
					orgOriginalPath = originalName.replace(/\.md$/i, ".org");
				}

				console.log(
					`[git-creation-time] 尝试原始文件的 .org 版本: ${orgOriginalPath}`,
				);
				const orgOriginalTime =
					await tryGetGitCreationTimeWithFollow(orgOriginalPath);
				if (orgOriginalTime) {
					console.log(
						`[git-creation-time] 通过原始 .org 文件获取到创建时间: ${formatLocalLogDate(orgOriginalTime)}`,
					);
					return orgOriginalTime;
				}
			}
			return null;
		}),
	);

	// 并行执行所有策略
	const times = await Promise.all(timePromises);
	const validTimes = times.filter((t): t is number => t !== null);

	if (validTimes.length > 0) {
		const earliest = Math.min(...validTimes);
		console.log(
			`[git-creation-time] 最终选择最早时间: ${formatLocalLogDate(earliest)} (从 ${validTimes.length} 个结果中)`,
		);
		return earliest;
	}

	throw new Error("cannot get git creation time");
}

// 追踪文件完整历史，取最早的提交时间
// 注意: logseq.Git.execCommand 已经在 graph 目录下运行，不需要 -C
async function tryGetGitCreationTimeWithFollow(
	filePath: string,
): Promise<number | null> {
	try {
		const gitCommand = [
			"log",
			`--date=format-local:${GIT_LOCAL_DATE_FORMAT}`,
			"--format=%ad",
			"--follow",
			"--",
			filePath,
		];

		console.log(`[git] 执行命令: git ${gitCommand.join(" ")}`);
		const result = await (logseq.Git?.execCommand?.(gitCommand) ??
			Promise.reject(new Error("Git helper unavailable")));
		console.log(
			`[git] 结果: stdout=${result.stdout ? result.stdout.substring(0, 100) : "(empty)"}`,
		);
		if (!result.stdout) return null;

		// git log 默认最新在最前，所以按行分割后，最后一行是最早的提交时间
		const lines = result.stdout.trim().split("\n").filter(Boolean);
		if (lines.length === 0) return null;

		return parseGitLocalDate(lines[lines.length - 1]);
	} catch (e) {
		console.error(`[git] 命令执行失败 (${filePath}):`, e);
		return null;
	}
}

function parseGitLocalDate(dateText: string): number | null {
	const timestamp = new Date(dateText.trim()).getTime();
	return Number.isNaN(timestamp) ? null : timestamp;
}

function formatLocalLogDate(timestamp: number): string {
	return new Date(timestamp).toString();
}

// 尝试获取文件重命名前的原始文件名
async function tryGetOriginalFileName(
	filePath: string,
): Promise<string | null> {
	try {
		const gitCommand = [
			"log",
			"--follow",
			"--name-only",
			"--format=",
			"-z",
			"--",
			filePath,
		];

		const result = await (logseq.Git?.execCommand?.(gitCommand) ??
			Promise.reject(new Error("Git helper unavailable")));
		if (!result.stdout) return null;

		// 分割 \0，取最后一个非空的项（最新在前，最旧在后）
		const lines = result.stdout.split("\0").filter((l: string) => l.trim());
		return lines.length > 0 ? lines[lines.length - 1].trim() : null;
	} catch {
		return null;
	}
}

// 正在进行中的 git 查询 map，用于去重并发请求
// 当同一个 fileId 的 git 查询正在运行时，后续请求直接等待相同的 Promise
const inflightFetches = new Map<number, Promise<number>>();

// git 创建时间缓存（首次 commit 时间不会变，用普通 Map 即可）
// Map<fileId, creationTimeMs>
const gitCreationTimeCache = new Map<number, number>();

// 每个页面的串行锁，防止同一页面的多次 checkAndUpdatePage 并发执行
// Map<pageId, Promise<void>>
const pageLocks = new Map<number, Promise<void>>();

// handleBlockChange 的 debounce timer map
// Map<pageId, timeoutId>
const pageDebounceTimers = new Map<number, ReturnType<typeof setTimeout>>();
const DEBOUNCE_MS = 500;

/**
 * 初始化插件设置
 */
function initializeSettings() {
	if (logseq.settings === undefined) {
		logseq.updateSettings({
			createTimePropertyName: "created",
			updateTimePropertyName: "updated",
			useGitCreationTime: true,
			ignorePages: "",
			forceUpdateCreatedTime: false,
			checkOnPageLoad: false,
		});
	}
}

/**
 * 根据用户语言加载相应的设置模式
 */
async function loadSettingsSchema() {
	const { preferredLanguage } = await logseq.App.getUserConfigs();
	const schema =
		preferredLanguage === "zh-CN" ? settingSchema : englishSettingSchema;
	logseq.useSettingsSchema(schema);
}

/**
 * 获取页面创建时间
 * @param fileId 文件ID
 * @param useGitCreationTime 是否使用Git创建时间
 * @returns 成功返回时间戳，失败/无配置返回 null
 */
async function getPageCreationTime(
	fileId: number | undefined,
	useGitCreationTime: boolean,
): Promise<number | null> {
	if (!fileId) {
		return null;
	} else if (useGitCreationTime) {
		// 先检查缓存（已有结果）
		const cached = gitCreationTimeCache.get(fileId);
		if (cached !== undefined) return cached;

		// 如果已经有正在进行的 git 查询，直接等待同一个 Promise（避免 race condition）
		const inflight = inflightFetches.get(fileId);
		if (inflight) {
			console.log(
				`[git-creation-time] fileId=${fileId} 查询进行中，等待已有的 Promise`,
			);
			return inflight.catch(() => null);
		}

		// 发起新的查询，并登记到 inflight map
		const fetchPromise = getGitFileCreationTime(fileId)
			.then((result) => {
				gitCreationTimeCache.set(fileId, result);
				return result;
			})
			.finally(() => {
				inflightFetches.delete(fileId);
			});

		inflightFetches.set(fileId, fetchPromise);
		return fetchPromise.catch(() => null);
	}
	return null;
}

/**
 * 检查页面是否应该被忽略
 * @param page 页面对象
 * @param ignorePages 忽略页面列表字符串
 */
function shouldIgnorePage(page: PageEntity, ignorePages?: string): boolean {
	// 如果是日记页面，则忽略
	if (page?.["journal?"]) return true;

	// 检查是否在忽略列表中
	const ignorePagesList =
		ignorePages
			?.split(",")
			.map((p) => p.trim().toLowerCase())
			.filter((p) => p.length > 0) || [];

	if (ignorePagesList.includes(page.name.toLowerCase())) {
		console.log(`page: ${page.name} defined in ignorePages is ignored`);
		return true;
	}

	return false;
}

/**
 * 判断单个块是否有内容（纯空白行不算）
 * 注意：属性行（如 `tags:: xxx`）也算内容——用户添加标签、套用模板属性
 * 都是主动编辑，应该触发 created/updated。
 */
function blockHasContent(content?: string | null): boolean {
	if (!content) return false;
	return content.split("\n").some((line) => line.trim() !== "");
}

type BlockChildren = NonNullable<BlockEntity["children"]>;

/**
 * 判断页面是否有内容（递归检查子块）
 * 只有真正的空白页（没有块 / 块内容全是空白）才不应该被自动加上 created/updated
 */
function pageHasContent(blocks?: BlockChildren | null): boolean {
	if (!blocks?.length) return false;
	return blocks.some((block) => {
		// children 里可能是 ["uuid", id] 引用，看不到内容，跳过
		if (Array.isArray(block)) return false;
		return blockHasContent(block?.content) || pageHasContent(block?.children);
	});
}

/**
 * 获取当前正在编辑的块 uuid；不在编辑态时返回 null
 */
async function getEditingBlockUuid(): Promise<string | null> {
	try {
		// 编辑态下 checkEditing 返回正在编辑块的 uuid（真值），否则返回 false
		const editing = await logseq.Editor.checkEditing();
		if (!editing) return null;
		if (typeof editing === "string") return editing;
		// 兜底：只拿到 true 时，用 getCurrentBlock 取正在编辑的块
		const currentBlock = await logseq.Editor.getCurrentBlock();
		return currentBlock?.uuid ?? null;
	} catch (error) {
		console.error("Error in getEditingBlockUuid:", error);
		return null;
	}
}

/**
 * updateBlock 前的写入守卫：
 * 1. 目标块正在被编辑——编辑器里的输入可能还没提交到 DB，
 *    整块 updateBlock 会用 DB 里的旧内容覆盖掉用户正在输入的内容；
 * 2. 内容在读取后又变了——计算新内容所用的快照已过期。
 * 两种情况都跳过本轮，等下一次 save-block 触发时用最新内容重算。
 */
async function isSafeToWriteBlock(
	blockUuid: string,
	expectedContent: string,
): Promise<boolean> {
	if ((await getEditingBlockUuid()) === blockUuid) {
		console.log(`[guard] block ${blockUuid} 正在编辑中，跳过本轮写入`);
		return false;
	}
	const latestBlock = await logseq.Editor.getBlock(blockUuid);
	if (latestBlock && latestBlock.content !== expectedContent) {
		console.log(`[guard] block ${blockUuid} 内容在读取后已变化，跳过本轮写入`);
		return false;
	}
	return true;
}

/**
 * 带串行锁的页面更新入口
 * 保证同一 pageId 的 checkAndUpdatePage 不会并发执行
 * @param repairOnly 只修复已有属性，不给还没有属性的页面新增（进入页面时用）
 */
async function serializedCheckAndUpdatePage(
	currentPage: PageEntity,
	repairOnly = false,
) {
	const pageId = currentPage.id as number;
	if (!pageId) return;

	// 等待前一个同页面操作完成
	const prevLock = pageLocks.get(pageId);

	let resolve: () => void;
	const myLock = new Promise<void>((r) => {
		resolve = r;
	});
	pageLocks.set(pageId, myLock);

	try {
		if (prevLock) {
			console.log(`[lock] pageId=${pageId} 等待前一个操作完成...`);
			await prevLock;
		}
		await checkAndUpdatePage(currentPage, repairOnly);
	} finally {
		resolve!();
		// 只在自己的锁还在时清理（避免清理掉后续排队的锁）
		if (pageLocks.get(pageId) === myLock) {
			pageLocks.delete(pageId);
		}
	}
}

/**
 * 处理数据块变化（带 debounce）
 */
function handleBlockChange(data: {
	blocks: BlockEntity[];
	txData: IDatom[];
	txMeta?: {
		outlinerOp: string;
		[key: string]: any;
	};
}) {
	// 过滤不相关的操作（同步检查，无需 debounce）
	const op = data.txMeta?.outlinerOp;
	if (op !== "save-block" && op !== "insert-blocks") return;
	if (data.txMeta?.undo || data.txMeta?.redo) return;
	if (!data.blocks?.length) return;

	const blockUuid = data.blocks[0].uuid;

	// 异步获取 pageId，然后 debounce
	logseq.Editor.getBlock(blockUuid)
		.then(async (block) => {
			const pageId = block?.page.id as number;
			if (!pageId) return;

			// 清除该页面之前的 debounce timer
			const existingTimer = pageDebounceTimers.get(pageId);
			if (existingTimer) {
				clearTimeout(existingTimer);
			}

			// 设置新的 debounce timer
			pageDebounceTimers.set(
				pageId,
				setTimeout(async () => {
					pageDebounceTimers.delete(pageId);
					try {
						// debounce 结束后重新获取最新的 page 数据
						const currentPage = await logseq.Editor.getPage(pageId, {
							includeChildren: false,
						});

						if (!currentPage || !currentPage.updatedAt) return;

						// 守卫：仅当该 pageId 是当前活跃页面时才处理
						// 避免预览/后台 DB 变化（非用户主动编辑）也去改动属性
						const activePage = await logseq.Editor.getCurrentPage();
						if (!activePage || activePage.id !== pageId) {
							console.log(`[guard] pageId=${pageId} 不是当前活跃页面，跳过`);
							return;
						}

						console.log(`[debounce] pageId=${pageId} debounce 结束，开始处理`);
						await serializedCheckAndUpdatePage(currentPage);
					} catch (error) {
						console.error("Error in debounced handleBlockChange:", error);
					}
				}, DEBOUNCE_MS),
			);
		})
		.catch((error) => {
			console.error("Error getting block in handleBlockChange:", error);
		});
}

/**
 * 检查并更新页面日期属性
 */
async function checkAndUpdatePage(currentPage: PageEntity, repairOnly = false) {
	try {
		// SAFETY: initializeSettings 保证了这些 key 一定存在，字段名与 Settings 一一对应
		const {
			createTimePropertyName,
			updateTimePropertyName,
			useGitCreationTime,
			ignorePages,
			forceUpdateCreatedTime,
		} = logseq.settings as unknown as Settings;

		// 检查页面是否应该被忽略
		if (shouldIgnorePage(currentPage, ignorePages)) return;

		const pageId = currentPage.id as number;
		const fileId = currentPage.file?.id;

		// 获取配置和时间（git 查询可能很慢，期间用户可能继续编辑页面）
		const [userConfigs, resolvedCreatedAtMs] = await Promise.all([
			logseq.App.getUserConfigs(),
			getPageCreationTime(fileId, useGitCreationTime),
		]);

		// 在写入前重新读取页面，避免用过期的 updatedAt 快照覆盖掉更新的值
		const latestPage = pageId
			? await logseq.Editor.getPage(pageId, { includeChildren: false })
			: currentPage;
		const page = latestPage ?? currentPage;
		if (!page.updatedAt) return;
		if (shouldIgnorePage(page, ignorePages)) return;

		const updatedAt = page.updatedAt as number;

		// 如果无法获取 Git 时间，使用当前时间作为 fallback（但标记这是一个 fallback）
		const isFallbackCreationTime = resolvedCreatedAtMs === null;
		const finalCreatedAtMs = resolvedCreatedAtMs ?? new Date().getTime();

		// 将时间戳转换为用户首选的日期格式
		const { preferredDateFormat } = userConfigs;
		const formattedUpdatedAt = format(new Date(updatedAt), preferredDateFormat);
		const formattedCreatedAt = format(
			new Date(finalCreatedAtMs),
			preferredDateFormat,
		);

		await handleDate(
			page.uuid,
			formattedUpdatedAt,
			formattedCreatedAt,
			updateTimePropertyName,
			createTimePropertyName,
			forceUpdateCreatedTime,
			isFallbackCreationTime,
			preferredDateFormat,
			repairOnly,
		);
	} catch (error) {
		console.error("Error in checkAndUpdatePage:", error);
	}
}

/**
 * 注册路由切换监听器
 */
function registerRouteChangeListener() {
	logseq.App.onRouteChanged(async ({ path, template }) => {
		try {
			// SAFETY: 同 checkAndUpdatePage，initializeSettings 已保证该 key 存在
			const { checkOnPageLoad } = logseq.settings as unknown as Settings;
			if (!checkOnPageLoad) return;

			// 只有在浏览页面时才触发（排除图谱、设置页面等）
			if (template === "/page/:name") {
				const pageName = decodeURIComponent(path.replace(/^\/page\//, ""));
				if (!pageName) return;

				const currentPage = await logseq.Editor.getPage(pageName, {
					includeChildren: false,
				});

				if (currentPage && currentPage.updatedAt) {
					console.log(
						`[route-change] 进入页面 ${pageName}，仅修复已有属性（不新增）`,
					);
					await serializedCheckAndUpdatePage(currentPage, true);
				}
			}
		} catch (error) {
			console.error("Error handling route change:", error);
		}
	});
}

/**
 * 注册数据块变化监听器
 */
function registerBlockChangeListener() {
	logseq.DB.onChanged((data) => {
		handleBlockChange(data);
	});
}

/**
 * 处理日期更新
 */
async function handleDate(
	pageIdentity: PageIdentity,
	updatedAt: string,
	createdAt: string,
	updateTimePropertyName: string,
	createTimePropertyName: string,
	forceUpdateCreatedTime: boolean,
	isFallbackCreationTime: boolean,
	preferredDateFormat: string,
	repairOnly = false,
) {
	console.log("handleDate 开始执行", {
		pageIdentity,
		updatedAt,
		createdAt,
		updateTimePropertyName,
		createTimePropertyName,
		forceUpdateCreatedTime,
		isFallbackCreationTime,
	});
	const currentBlocksTree = await logseq.Editor.getPageBlocksTree(pageIdentity);

	if (!currentBlocksTree || currentBlocksTree.length === 0) {
		console.log("handleDate 提前退出: 页面块树为空");
		return;
	}

	const firstBlock = await logseq.Editor.getBlock(currentBlocksTree[0].uuid);
	console.log("获取到第一个块:", {
		blockUuid: currentBlocksTree[0].uuid,
		content: firstBlock?.content,
	});

	if (!firstBlock) {
		console.log("handleDate 提前退出: 无法获取第一个块");
		return;
	}

	// 编辑守卫：页面第一个块（写入目标）正在被编辑时，本轮不写入。
	// 编辑器里的最新输入可能还没提交到 DB，整块覆盖会把用户输入到一半的
	// tags 等内容刷掉；用户离开该块时的 save-block 会重新触发并补上属性。
	if ((await getEditingBlockUuid()) === currentBlocksTree[0].uuid) {
		console.log(
			`[guard] block ${currentBlocksTree[0].uuid} 正在编辑中，本轮跳过，等编辑结束后再处理`,
		);
		return;
	}

	// repairOnly（进入页面）时也检查 updated 是否正确：已存在但过期就要修复
	if (
		firstBlock.content?.includes(`${createTimePropertyName}:: `) &&
		firstBlock.content?.includes(`${updateTimePropertyName}:: `)
	) {
		const created = firstBlock.content?.match(
			new RegExp(`${createTimePropertyName}:: \\[\\[([^\\]]+)\\]\\](?:\\r?\\n|$)`),
		);
		const updatedCorrect = firstBlock.content?.match(
			new RegExp(
				`${updateTimePropertyName}:: \\[\\[${updatedAt}\\]\\](?:\\r?\\n|$)`,
			),
		);

		let createdIsCorrect = true;
		if (forceUpdateCreatedTime && !isFallbackCreationTime && created) {
			// 防御规则：created 只能往回走，绝不能往前走
			// 解析已有的 created 日期和新的 created 日期进行比较
			const existingDate = parse(created[1], preferredDateFormat, new Date());
			const newDate = parse(createdAt, preferredDateFormat, new Date());
			if (isValid(existingDate) && isValid(newDate) && newDate >= existingDate) {
				// 新日期不比旧日期更早，保留原样
				console.log(
					`[guard] 新 created 日期 (${createdAt}) 不比已有日期 (${created[1]}) 更早，跳过更新`,
				);
				createdIsCorrect = true;
			} else {
				createdIsCorrect = created[1] === createdAt;
			}
		}

		console.log("正则匹配结果:", {
			hasCreated: !!created,
			updatedCorrect: !!updatedCorrect,
			expectedUpdatedAt: updatedAt,
			createdIsCorrect,
		});

		if (created && updatedCorrect && createdIsCorrect) {
			console.log(
				"handleDate 提前退出: 满足退出条件（已存在 created、updated 正确，且创建时间正确或未开启强制更新）",
			);
			return;
		}
	}

	// 处理已有 updated 属性或者 created 属性的情况
	if (
		firstBlock.content?.includes(`${updateTimePropertyName}:: `) ||
		firstBlock.content?.includes(`${createTimePropertyName}:: `)
	) {
		console.log("调用 updateExistingProperties 更新已有属性");
		await updateExistingProperties(
			firstBlock,
			currentBlocksTree[0].uuid,
			updatedAt,
			createdAt,
			updateTimePropertyName,
			createTimePropertyName,
			forceUpdateCreatedTime,
			isFallbackCreationTime,
			preferredDateFormat,
			repairOnly,
		);
	} else {
		// 纯空白页（新建后还没写任何东西）不应该被加上 created/updated；
		// 但只有属性行（比如刚添加的 tags::）也算内容，要正常添加
		if (!pageHasContent(currentBlocksTree)) {
			console.log(
				"handleDate 提前退出: 页面没有任何内容（空白页），暂不添加日期属性",
			);
			return;
		}
		// 进入页面（repairOnly）默认不新增，避免"没改内容也被加上 created/updated"。
		// 例外：git 能给出真实创建时间（文件已在 git 历史里），说明这个页面早就存在，
		// 补上的是真实历史时间而不是"现在"，可以安全回填。
		if (repairOnly) {
			if (isFallbackCreationTime) {
				console.log(
					"handleDate 提前退出: 页面还没有日期属性，且 git 没有可用创建时间，等待真实内容变更后再添加",
				);
				return;
			}
			console.log(
				"handleDate: 进入页面，但 git 能提供真实创建时间，回填缺失的日期属性",
			);
		}
		console.log("调用 addNewProperties 添加新属性");
		await addNewProperties(
			firstBlock,
			currentBlocksTree[0].uuid,
			updatedAt,
			createdAt,
			updateTimePropertyName,
			createTimePropertyName,
		);
	}
	console.log("handleDate 执行完成");
}

/**
 * 更新已存在的属性
 */
async function updateExistingProperties(
	firstBlock: BlockEntity,
	blockUuid: string,
	updatedAt: string,
	createdAt: string,
	updateTimePropertyName: string,
	createTimePropertyName: string,
	forceUpdateCreatedTime: boolean,
	isFallbackCreationTime: boolean,
	preferredDateFormat: string,
	repairOnly = false,
) {
	console.log("updateExistingProperties 开始执行", {
		blockUuid,
		updatedAt,
		createdAt,
	});
	const oldContent = firstBlock.content;
	let newContent = oldContent.trim();

	// 更新 updated 属性
	// repairOnly（进入页面）不新增缺失的 updated，但已存在且过期的要修好
	if (repairOnly && !oldContent.includes(`${updateTimePropertyName}:: `)) {
		console.log("跳过新增 updated 属性（repairOnly：本次没有内容变化）");
	} else if (oldContent.includes(`${updateTimePropertyName}:: `)) {
		console.log("更新已有的 updated 属性");
		const oldRegex = new RegExp(
			`${updateTimePropertyName}:: \\[\\[[^\\]]+\\]\\]`,
		);
		const oldMatch = oldContent.match(oldRegex);
		console.log("旧的 updated 属性:", oldMatch ? oldMatch[0] : "未找到匹配");

		// 防御规则：updated 只能往前走，不能因为页面快照过期而回退
		const oldUpdatedValue = oldContent.match(
			new RegExp(`${updateTimePropertyName}:: \\[\\[([^\\]]+)\\]\\]`),
		);
		let shouldUpdateUpdated = true;
		if (oldUpdatedValue) {
			const existingDate = parse(
				oldUpdatedValue[1],
				preferredDateFormat,
				new Date(),
			);
			const newDate = parse(updatedAt, preferredDateFormat, new Date());
			if (isValid(existingDate) && isValid(newDate) && newDate < existingDate) {
				shouldUpdateUpdated = false;
				console.log(
					`[guard] 不覆盖 updated: 新日期 (${updatedAt}) 早于已有日期 (${oldUpdatedValue[1]})`,
				);
			}
		}

		if (shouldUpdateUpdated) {
			const replaceRegex = new RegExp(
				`${updateTimePropertyName}:: \\[\\[[^\\]]+\\]\\](?:\\r?\\n|$)`,
			);
			newContent = newContent.replace(
				replaceRegex,
				`${updateTimePropertyName}:: [[${updatedAt}]]\n`,
			);
		}
	} else {
		// 如果没有 updated 属性，添加它
		console.log("添加新的 updated 属性");
		newContent = `${newContent}\n${updateTimePropertyName}:: [[${updatedAt}]]\n`;
	}

	// 如果没有 created 属性，添加它;如果已存在，根据 forceUpdateCreatedTime 判断是否覆盖
	if (!oldContent.includes(`${createTimePropertyName}:: `)) {
		if (repairOnly) {
			console.log("跳过新增 created 属性（repairOnly：本次没有内容变化）");
		} else {
			console.log("添加新的 created 属性");
			newContent = `${newContent}\n${createTimePropertyName}:: [[${createdAt}]]\n`;
		}
	} else {
		// 只有当开启了 forceUpdate，且拿到了真实的 Git 时间（非 fallback），
		// 且新日期比现有日期更早时，才覆盖已有的 created 时间！
		if (forceUpdateCreatedTime && !isFallbackCreationTime) {
			const createdRegex = new RegExp(
				`${createTimePropertyName}:: \\[\\[([^\\]]+)\\]\\](?:\\r?\\n|$)`,
			);
			const oldCreatedMatch = oldContent.match(createdRegex);

			// 防御规则：created 只能往回走，绝不能往前走
			let shouldUpdate = true;
			if (oldCreatedMatch) {
				const existingDate = parse(
					oldCreatedMatch[1],
					preferredDateFormat,
					new Date(),
				);
				const newDate = parse(createdAt, preferredDateFormat, new Date());
				if (isValid(existingDate) && isValid(newDate) && newDate >= existingDate) {
					shouldUpdate = false;
					console.log(
						`[guard] 不覆盖 created: 新日期 (${createdAt}) 不比已有日期 (${oldCreatedMatch[1]}) 更早`,
					);
				}
			}

			if (shouldUpdate) {
				console.log(
					"强制更新已存在的 created 属性:",
					oldCreatedMatch ? oldCreatedMatch[0].trim() : "未找到匹配",
					"->",
					`${createTimePropertyName}:: [[${createdAt}]]`,
				);
				// 需要用不带捕获组的 regex 来 replace
				const replaceRegex = new RegExp(
					`${createTimePropertyName}:: \\[\\[[^\\]]+\\]\\](?:\\r?\\n|$)`,
				);
				newContent = newContent.replace(
					replaceRegex,
					`${createTimePropertyName}:: [[${createdAt}]]\n`,
				);
			}
		} else {
			console.log(
				`保留已有的 created 属性 (forceUpdate=${forceUpdateCreatedTime}, isFallback=${isFallbackCreationTime})`,
			);
		}
	}

	// 内容没变化就不写入，避免无意义地触发页面 mtime 变化
	if (newContent === oldContent) {
		console.log("updateExistingProperties 内容无变化，跳过写入");
		return;
	}

	// 写入守卫：目标块没在编辑、且内容和计算 newContent 所用的快照一致才写
	if (!(await isSafeToWriteBlock(blockUuid, firstBlock.content ?? ""))) {
		return;
	}

	await logseq.Editor.updateBlock(blockUuid, newContent);
}

/**
 * 添加新的属性
 */
async function addNewProperties(
	firstBlock: BlockEntity,
	blockUuid: string,
	updatedAt: string,
	createdAt: string,
	updateTimePropertyName: string,
	createTimePropertyName: string,
) {
	console.log("addNewProperties 开始执行", { blockUuid, updatedAt, createdAt });
	// 检查第一个块是否为属性块（每行都是 xxx:: xxx 的形式）
	const oldContent = firstBlock?.content;
	const isPropertyBlock = oldContent
		?.split("\n")
		.every((line) => line.trim() === "" || /^[^:]+::/.test(line.trim()));

	console.log("属性块检查:", { isPropertyBlock, oldContent });

	// 如果是属性块，直接在末尾添加新的属性
	if (isPropertyBlock) {
		console.log("向属性块添加新属性");
		const updatedPart = `\n${updateTimePropertyName}:: [[${updatedAt}]]`;
		const newContent = `${oldContent.trimEnd()}\n${createTimePropertyName}:: [[${createdAt}]]${updatedPart}\n`;
		console.log("准备更新块", { blockUuid, oldContent, newContent });
		try {
			// 写入守卫：目标块没在编辑、且内容和构建 newContent 所用的快照一致才写
			if (!(await isSafeToWriteBlock(blockUuid, oldContent ?? ""))) {
				return;
			}
			await logseq.Editor.updateBlock(blockUuid, newContent);
			console.log("块更新成功");
		} catch (error) {
			console.error("块更新失败:", error);
		}
	} else {
		// 如果不是属性块，创建新的属性块
		console.log("创建新的属性块");
		const updatedPart = `${updateTimePropertyName}:: [[${updatedAt}]]\n`;
		const newContent = `${createTimePropertyName}:: [[${createdAt}]]\n${updatedPart}`;
		console.log("准备插入块", {
			parentUuid: firstBlock.uuid,
			newContent,
			before: true,
		});
		try {
			await logseq.Editor.insertBlock(firstBlock.uuid, newContent.trimEnd(), {
				before: true,
			});
			console.log("块插入成功");
		} catch (error) {
			console.error("块插入失败:", error);
		}
	}
}

/**
 * 主函数
 */
async function main() {
	console.info(`#${pluginId}: MAIN`);

	// 初始化插件设置
	initializeSettings();

	// 加载设置模式
	await loadSettingsSchema();

	// 注册块变化监听器
	registerBlockChangeListener();

	// 注册路由切换监听器
	registerRouteChangeListener();
}

// 启动插件
logseq.ready(main).catch(console.error);
