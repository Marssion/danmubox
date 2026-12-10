import type {
  AiModelConfig,
  AiStrategyAnalysis,
  CleanedCommentRecord,
  Cleaning14StepStats,
  CleaningConfig,
  CleaningEntityStat,
  CleaningGateStats,
  CleaningGenre,
  CleaningGenreSelection,
  CleaningRunReport,
  CleaningUsageStats,
  ComplianceAuditEntry,
  EventAssertion,
  EventCard,
  EventEmotion,
  EventTarget,
  IptvExportConfig,
  ParsedDanmuItem,
  ReactionMoment,
} from '../types/danmu';
import {
  formatSeconds,
  serializeToIptvRawV1,
} from './danmuFormats';

// ============================================================
// AI Proxy Client Helpers (/api/ai-proxy/*)
// ============================================================

export interface AiProxyStatus {
  hasServerLlmKey: boolean;
  hasServerEmbeddingKey: boolean;
  serverBaseUrl: string;
  serverModel: string;
  serverEmbeddingBaseUrl: string;
  serverEmbeddingModel: string;
}

export async function getAiProxyStatus(): Promise<AiProxyStatus> {
  const res = await fetch('/api/ai-proxy/status');
  if (!res.ok) {
    throw new Error(`无法获取 AI 代理状态 (HTTP ${res.status})`);
  }
  return (await res.json()) as AiProxyStatus;
}

export async function fetchAiModels(
  baseUrl: string,
  apiKey?: string
): Promise<{ models: string[]; latencyMs: number }> {
  const res = await fetch('/api/ai-proxy/models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl, apiKey }),
  });
  const data = (await res.json()) as {
    models?: string[];
    latencyMs?: number;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(data.error || `获取模型列表失败 (HTTP ${res.status})`);
  }
  return {
    models: Array.isArray(data.models) ? data.models : [],
    latencyMs: data.latencyMs || 0,
  };
}

export async function testAiConnection(
  baseUrl: string,
  apiKey: string | undefined,
  model: string
): Promise<{ ok: boolean; reply: string; latencyMs: number }> {
  const res = await fetch('/api/ai-proxy/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl, apiKey, model }),
  });
  const data = (await res.json()) as {
    ok?: boolean;
    reply?: string;
    latencyMs?: number;
    error?: string;
  };
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `连接模型失败 (HTTP ${res.status})`);
  }
  return {
    ok: true,
    reply: data.reply || 'OK',
    latencyMs: data.latencyMs || 0,
  };
}

interface ChatCallResult {
  content: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
  };
  latencyMs: number;
}

async function callAiChat(
  aiConfig: AiModelConfig,
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  options: { temperature?: number; maxTokens?: number; signal?: AbortSignal } = {}
): Promise<ChatCallResult> {
  const res = await fetch('/api/ai-proxy/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl: aiConfig.baseUrl,
      apiKey: aiConfig.apiKey,
      model: aiConfig.model,
      messages,
      temperature: options.temperature ?? aiConfig.temperature ?? 0.7,
      maxTokens: options.maxTokens ?? 2400,
    }),
    signal: options.signal,
  });
  const data = (await res.json()) as Partial<ChatCallResult> & {
    error?: string;
    status?: number;
  };
  if (!res.ok) {
    const err = new Error(data.error || `LLM 请求失败 (HTTP ${res.status})`);
    (err as Error & { status?: number }).status = data.status || res.status;
    throw err;
  }
  return {
    content: data.content || '',
    usage: {
      promptTokens: Number(data.usage?.promptTokens || 0),
      completionTokens: Number(data.usage?.completionTokens || 0),
      cachedTokens: Number(data.usage?.cachedTokens || 0),
    },
    latencyMs: data.latencyMs || 0,
  };
}

async function callAiEmbeddings(
  aiConfig: AiModelConfig,
  input: string[],
  signal?: AbortSignal
): Promise<{ embeddings: number[][]; tokens: number }> {
  const res = await fetch('/api/ai-proxy/embeddings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl: aiConfig.embeddingBaseUrl || aiConfig.baseUrl,
      apiKey: aiConfig.embeddingApiKey || aiConfig.apiKey,
      model: aiConfig.embeddingModel,
      input,
    }),
    signal,
  });
  const data = (await res.json()) as {
    embeddings?: number[][];
    tokens?: number;
    error?: string;
  };
  if (!res.ok || !Array.isArray(data.embeddings)) {
    throw new Error(data.error || `向量接口请求失败 (HTTP ${res.status})`);
  }
  return {
    embeddings: data.embeddings,
    tokens: Number(data.tokens || 0),
  };
}

// ============================================================
// Genre Profiles & Rule Lexicons
// ============================================================

export const GENRE_PROFILES: Record<
  CleaningGenre,
  {
    label: string;
    windowSec: number;
    simThreshold: number;
    desc: string;
  }
> = {
  anime: {
    label: '动画 / 国漫',
    windowSec: 18,
    simThreshold: 0.48,
    desc: '快节奏短反应、名场面集中，18s 滑窗聚合',
  },
  costume: {
    label: '古装 / 权谋',
    windowSec: 24,
    simThreshold: 0.45,
    desc: '强人物关系与台词伏笔，24s 滑窗聚合 + 实体锁定',
  },
  modern: {
    label: '现代 / 都市',
    windowSec: 20,
    simThreshold: 0.47,
    desc: '日常对话与情绪共鸣为主，20s 滑窗聚合',
  },
};

const VALID_EMOTIONS: EventEmotion[] = [
  '开心',
  '惊讶',
  '感动',
  '愤怒',
  '吐槽',
  '紧张',
  '期待',
  '喜爱',
  '疑惑',
  '悲伤',
  '平静',
];

const VALID_TARGETS: EventTarget[] = [
  '剧情',
  '角色',
  '演员',
  '画面',
  '音乐',
  '台词',
  '其他',
];

const VALID_ASSERTIONS: EventAssertion[] = [
  'fact',
  'question',
  'guess',
  'reaction',
  'opinion',
  'sarcasm',
  'emotion',
];

// Platform-specific terms (Bilibili, Tencent, iQIYI, Youku, Mango, Douyin, Xiaohongshu, etc.)
const PLATFORM_TERM_PATTERNS: Array<{ re: RegExp; label: string }> = [
  {
    re: /(一键三连|求三连|已三连|记得三连|必须三连|先三连|三连走起|点赞投币|投币收藏|投币|硬币|白嫖|下次一定|充电|大航海|舰长|提督|总督|求点赞|点个赞|点赞点赞|给个赞|赞一个)/i,
    label: '平台互动特征词（三连/点赞/投币/收藏/充电等）',
  },
  {
    re: /(点个关注|求关注|已关注|关注了|取消关注|取关|追番|追更打卡|追剧打卡|大会员|小破站|破站|b站|B站|哔哩哔哩|bilibili|up主|UP主|阿婆主|百大|审核大大)/i,
    label: 'B站平台特征词（关注/追番/大会员/UP主等）',
  },
  {
    re: /(弹幕护体|弹幕礼仪|弹幕薄了|弹幕厚了|弹幕怎么少了|弹幕怎么没了|关弹幕|开弹幕|发弹幕|刷弹幕|弹幕池|弹幕打卡|留名|打卡|签到)/i,
    label: '弹幕播放器/打卡留名交互词',
  },
  {
    re: /(腾子|鹅厂|腾讯视频|腾讯|桃厂|爱奇艺|优酷|芒果tv|芒果台|超前点播|超点|svip|\bvip\b|开通会员|会员专属|热搜来的|微博来的|抖音来的|快手来的|小红书来的|豆瓣来的|上热搜|冲热度|官方置顶|解锁抢先看|点亮小红心)/i,
    label: '视频/社交平台特征词（VIP/腾讯/爱奇艺/热搜等）',
  },
  {
    re: /20\d{2}\s*[-./年]\s*\d{1,2}\s*(?:[-./月]\s*\d{1,2}|月)/,
    label: '日期时间打卡/考古类平台弹幕',
  },
  {
    re: /(前来考古|过来考古|回来考古|考古队|完结重刷|学前篇完结|看完第?[一二三四五六七八九十百\d]+[集话期部]?回来|刚看完.{0,8}回来|刚看完.{0,8}过来|二刷报道|三刷报道|重刷报道)/,
    label: '跨集考古/重刷报到类弹幕',
  },
];

// IPTV living-room big-screen non-compliant terms (ads, profanity, fan-war, non-TV mobile/PC player controls)
const IPTV_NONCOMPLIANT_PATTERNS: Array<{ re: RegExp; label: string }> = [
  {
    re: /https?:\/\/|www\.[a-z0-9-]+\./i,
    label: '外部网址/链接引流',
  },
  {
    re: /(微信|加v|加微|vx|v信|公众号|扣扣|加群|领券|下单|同款|拼多多|淘宝|闲鱼|代充|免费看|全集资源|网盘|私信我|赌博|博彩|兼职日结|刷单|外挂|代练|色情|约炮|裸聊)/i,
    label: '广告引流或违法违规词',
  },
  {
    re: /(傻逼|煞笔|沙雕滚|操你|草泥马|妈的|他妈|尼玛|狗屎|去死|滚蛋|滚出去|废物|智障|脑残|丑逼|贱人|婊子|卧槽|握草|我操|我草|我靠|你是250|二百五|nmsl|cnm|tmd|\bsb\b|\bwc\b)/i,
    label: '低俗脏话或不文明用语（大屏不合规）',
  },
  {
    re: /(粉丝控评|水军滚|别拉踩|拉踩|互撕|黑粉|防爆|刷播放量|买热搜|资本丑孩|资本强捧|滚出娱乐圈|封杀)/i,
    label: '饭圈互撕或引战拉踩（大屏不合规）',
  },
  {
    re: /(横屏|竖屏|全屏观看|0\.5倍速|1\.5倍速|2倍速|3倍速|倍速观看|开倍速|清屏|截屏|录屏|进度条|空降成功|空降坐标|感谢空降|护眼模式|跳过片头|跳过片尾|切画质|1080p|4k画质)/i,
    label: '非大屏终端交互词（倍速/进度条/空降/横竖屏等）',
  },
];

const AD_OR_SPAM_PATTERNS: RegExp[] = [/^\d{5,}$/];

const CHECKIN_SPAM_RE =
  /^(?:打卡|签到|每日打卡|第一|第二|前排|沙发|板凳|路过|冒泡|水经验|到此一游|留名|已三连|报道|报到|来晚了|热乎的|来了|来啦|我来了|大家好|重温|考古|二刷|三刷|四刷|五刷|\d+刷|第[一二三四五六七八九十\d]+遍|第[一二三四五六七八九十\d]+刷)[!！。.~～\s]*$/;

// Stop phrases never treated as character/entity names
const ENTITY_STOPWORDS = new Set([
  '哈哈', '哈哈哈', '笑死', '真的', '这个', '那个', '什么', '怎么', '为什么',
  '但是', '就是', '不是', '可以', '没有', '已经', '现在', '觉得', '感觉',
  '知道', '看到', '好看', '好美', '好帅', '好听', '可爱', '厉害', '太好',
  '太美', '太帅', '心疼', '气死', '吓死', '泪目', '破防', '绝了', '来了',
  '开始', '结束', '剧情', '镜头', '画面', '台词', '演技', '颜值', '衣服',
  '造型', '配乐', '声音', '原声', '喜欢', '讨厌', '终于', '原来', '居然',
  '竟然', '突然', '一起', '一下', '一点', '一直', '一样', '还是', '还有',
  '如果', '因为', '所以', '虽然', '而且', '或者', '不过', '只是', '这么',
  '那么', '这样', '那样', '这里', '那里', '大家', '我们', '你们', '他们',
  '她们', '自己', '别人', '应该', '可能', '一定', '肯定', '必须', '需要',
  '希望', '期待', '高能', '预警', '名场面', '弹幕', '前面', '后面', '小时',
  '时候', '地方', '东西', '事情', '问题', '意思', '有点', '非常', '特别',
  '完全', '简直', '确实', '实在', '真是', '也是', '都是', '好家伙', '我的天',
  '天啊', '救命', '加油', '注意', '小心', '可怜', '无语', '离谱', '牛逼',
  '好甜', '好虐', '好惨', '好坏', '好凶', '好惨啊', '太惨了', '真好看',
  '小姐', '少爷', '夫人', '老爷', '大人', '姑娘', '公子', '皇上', '娘娘',
  '太后', '王爷', '世子', '丫鬟', '管家', '大夫', '师傅', '师父', '妈妈',
  '爸爸', '哥哥', '姐姐', '弟弟', '妹妹', '女主', '男主', '女二', '男二',
  '反派', '配角', '主角', '导演', '编剧', '剧组', '老师', '同学', '名字',
  '么知道', '不知道', '怎么知道', '谁知道', '我知道', '你知道', '哪知道',
  '第一集', '第一话', '大电影', '电影', '动画', '动漫', '番剧', '国漫',
  '片头', '片尾', '主题曲', '配音', '声优', '画风', '画质', '经费', '作者',
  '观众', '大家', '孩子', '小孩', '猫咪', '黑猫', '小猫', '猫猫', '小狗',
  '时候', '时间', '今天', '明天', '昨天', '今年', '去年', '以后', '以前',
  '记得', '忘记', '忘了', '想起', '重刷', '重温', '二刷', '三刷', '考古',
  '完结', '更新', '催更', '有生之年', '学前篇', '正片', '开头', '结尾',
]);

// Written / AI-slop clichés & generic template filler rejected by Gate 4
const AI_SLOP_PATTERNS: RegExp[] = [
  /这一幕/,
  /扣人心弦/,
  /令人/,
  /值得深思/,
  /令人动容/,
  /引人深思/,
  /耐人寻味/,
  /不仅如此/,
  /总而言之/,
  /综上所述/,
  /可谓是/,
  /堪称一绝/,
  /不得不说/,
  /命运的齿轮/,
  /情感共鸣/,
  /深刻揭示/,
  /淋漓尽致/,
  /生动刻画/,
  /极具张力/,
  /作为观众/,
  /体现了.+的/,
  /展现了.+的/,
  /刻画了.+的/,
  /这段日常节奏挺舒服/,
  /慢慢看挺耐品/,
  /先喘口气后面估计要起风波/,
  /慢慢铺陈人物关系挺耐看/,
  /(event_card|emotion_strength|named_entities|assertion|target|source_texts)/i,
  /[【】{}[\]]/,
  /^["'“].+["'”]$/,
];

// ============================================================
// Curated Original Template Pool (B/C Tier & Safe Zero-Cost Fallback)
// ============================================================

const TEMPLATE_POOL: Record<EventEmotion, Record<EventTarget, string[]>> = {
  开心: {
    角色: ['{entity}这一段太讨喜了', '{entity}笑起来真治愈', '看{entity}这样心情瞬间好了', '这小表情太灵动了'],
    剧情: ['这段看得嘴角压不住了', '终于等到这一段爽戏', '这里太欢乐了哈哈哈', '节奏真舒服看得开心'],
    演员: ['{entity}这小细节演得太自然', '这段表演松弛感拉满', '微表情拿捏得太准了'],
    画面: ['这构图看得太舒心了', '光影质感真绝', '这一帧直接能当壁纸'],
    音乐: ['这首插曲一响氛围直接对味', '配乐卡点太舒服了'],
    台词: ['这句台词接得太妙了', '说话怎么这么有梗啊'],
    其他: ['这段看着真解压', '莫名被逗乐了哈哈', '快乐来得太突然了'],
  },
  惊讶: {
    角色: ['{entity}居然来这一手', '万万没想到{entity}会这样', '{entity}这反差也太大了吧'],
    剧情: ['好家伙这反转来得猝不及防', '剧情直接急转弯了', '天呐居然还能这样展开', '信息量一下拉满了'],
    演员: ['{entity}这爆发力吓我一跳', '眼神一下就变了太绝'],
    画面: ['这个转场镜头太惊艳了', '这特效大场面直接看呆'],
    音乐: ['这配乐一变味儿鸡皮疙瘩起来了', '音乐突然拉高太顶了'],
    台词: ['这句话信息量好大', '刚那句台词听得我一愣'],
    其他: ['好家伙真是没想到', '这波操作属实惊呆了', '刚才发生了什么我再看一眼'],
  },
  感动: {
    角色: ['{entity}也太让人心疼了吧', '被{entity}这份真心戳到了', '{entity}真的扛了太多'],
    剧情: ['这段直接看红眼眶了', '谁懂啊这里后劲太大', '刚刚还笑着这下直接破防', '纸巾已经准备好了'],
    演员: ['{entity}这哭戏感染力太强了', '眼泪掉下来的瞬间跟着难受'],
    画面: ['这镜头一推氛围直接催泪', '这个远景拍得太有宿命感了'],
    音乐: ['这首配乐一进直接绷不住', '旋律一起眼泪就不争气了'],
    台词: ['这句台词说进心坎里了', '轻轻一句话杀伤力好大'],
    其他: ['这一段真的好戳人', '看得心里酸酸暖暖的', '后劲上来了'],
  },
  愤怒: {
    角色: ['{entity}怎么能干出这种事', '看{entity}这嘴脸拳头硬了', '快点给{entity}安排报应吧'],
    剧情: ['气得我血压都上来了', '这什么窒息操作啊', '快点到打脸环节行不行', '越看越来气真想冲进屏幕'],
    演员: ['演得太气人了说明演技真好', '这副嘴脸演活了看得想打人'],
    画面: ['这个特写看得人火大', '光看这眼神就来气'],
    音乐: ['气氛烘托得更让人上火了', '这鼓点敲得我血压飙升'],
    台词: ['居然还有脸说出这种话', '听完这句直接气笑了'],
    其他: ['拳头硬了真忍不了', '谁来管管啊太气人了', '气得我猛拍桌子'],
  },
  吐槽: {
    角色: ['{entity}这波操作属实看乐了', '{entity}是不是有点太轴了', '咱就是说{entity}清醒一点'],
    剧情: ['编剧这脑洞也是没谁了', '这展开离谱中带着合理', '经典桥段虽迟但到', '这波强行巧合我给满分'],
    演员: ['憋笑一定很辛苦吧', '这表情管理快下线了哈哈'],
    画面: ['这滤镜差点没认出来', '这个道具看着有点出戏哈哈'],
    音乐: ['这配乐响得有点突然哈哈', '配乐老师今天加鸡腿'],
    台词: ['这台词说出来自己不笑场吗', '槽点太多一时不知从哪吐起'],
    其他: ['好家伙这操作真离谱', '槽多无口先笑为敬', '咱就是说大可不必'],
  },
  紧张: {
    角色: ['{entity}千万别被发现了', '替{entity}捏一把冷汗', '{entity}快跑啊别回头'],
    剧情: ['大气都不敢喘一口', '心脏砰砰跳要出大事了', '节奏突然紧起来了', '千万别在这个节骨眼翻车'],
    演员: ['这眼神戏压迫感太强了', '光看表情就跟着紧张起来'],
    画面: ['这镜头切得心都提到嗓子眼了', '暗光氛围压迫感好足'],
    音乐: ['这配乐一响感觉马上要出事', '心跳跟着鼓点一起加速'],
    台词: ['这话里全是试探啊', '每说一句都像在走钢丝'],
    其他: ['手心都出汗了', '屏住呼吸看下一秒', '感觉大事不妙'],
  },
  期待: {
    角色: ['坐等{entity}后面反杀', '好想看{entity}接下来怎么破局', '期待{entity}放大招'],
    剧情: ['铺垫这么久重头戏要来了吧', '这一段太上头了根本看不够', '后面肯定有大反转', '越来越上头了根本停不下来'],
    演员: ['期待{entity}后面的高光戏份', '后面对手戏一定很精彩'],
    画面: ['这大场面质感拉满后面肯定更炸', '制作这么稳后面有的看了'],
    音乐: ['前奏一响就知道名场面稳了', '战歌起的感觉来了'],
    台词: ['这句话绝对是后面大伏笔', '先记下来后面肯定会回收'],
    其他: ['高能要来了坐稳扶好', '越来越有意思了', '根本不够看啊'],
  },
  喜爱: {
    角色: ['{entity}也太有魅力了吧', '彻底被{entity}圈粉了', '{entity}出场自带光环', '太吃{entity}这一挂了'],
    剧情: ['这段互动也太好嗑了吧', '细水长流的感觉最戳人', '这一段我能反复看十遍'],
    演员: ['{entity}状态太好了吧', '{entity}古装仪态真绝', '声音和演技都好稳'],
    画面: ['这套服化道太养眼了', '每个镜头都拍得好好看', '色调太舒服了审美在线'],
    音乐: ['这首曲子太好听了求歌名', '配乐氛围感拉满好喜欢'],
    台词: ['这句说得太苏了谁顶得住', '原声台词听着真舒服'],
    其他: ['质感真的太好了', '审美完全长在我的点上', '越看越喜欢'],
  },
  疑惑: {
    角色: ['{entity}到底打的什么算盘', '{entity}这一步是真心的吗', '{entity}藏着什么秘密吧'],
    剧情: ['这里是不是埋了什么伏笔', '没看太懂这里为啥突然这样', '总感觉事情没表面这么简单', '谁来解释一下刚才那个细节'],
    演员: ['这个眼神到底是什么意思呀', '刚刚那个停顿是有深意吗'],
    画面: ['刚刚镜头特意给了个特写为啥', '角落里那个东西是线索吗'],
    音乐: ['这儿配乐怎么突然安静了', '声音细节里是不是藏着提示'],
    台词: ['刚那句话是不是话里有话', '怎么总觉得这话另有隐情'],
    其他: ['脑子有点转不过来了', '这背后肯定还有隐情吧', '越想越觉得不对劲'],
  },
  悲伤: {
    角色: ['{entity}这一生也太苦了', '看着{entity}这样真的好难受', '心疼{entity}一秒钟'],
    剧情: ['怎么突然开始刀人了', '这刀子扎得太狠了吧', '编剧你没有心啊', '刚给点甜头就来虐的'],
    演员: ['破碎感演得太绝了看着难受', '这一滴泪直接让人心碎'],
    画面: ['这个背影看着好孤单', '色调冷下来一下就悲凉了'],
    音乐: ['悲伤的bgm一响我就知道要刀', '这旋律听得心里发紧'],
    台词: ['听完这句话整个人都emo了', '怎么能说出这么扎心的话'],
    其他: ['心里堵得慌', '这一段太虐了不敢细看', '刀得猝不及防'],
  },
  平静: {
    角色: ['{entity}这波处理挺稳重的', '看{entity}慢慢成长还挺欣慰'],
    剧情: ['这段日常节奏挺舒服的', '慢慢铺陈人物关系挺耐看', '先喘口气后面估计要起风波'],
    演员: ['自然松弛看着很舒服', '台词功底挺扎实的'],
    画面: ['空镜拍得很有意境', '布景细节做得很用心'],
    音乐: ['这段轻音乐听着挺惬意', '环境音做得挺真实的'],
    台词: ['这话听着挺实在的', '聊家常也挺有味道'],
    其他: ['慢慢看挺耐品的', '这段氛围很舒服', '节奏刚刚好'],
  },
};

// ============================================================
// Text Normalization, Similarity & Rule Inference Utilities
// ============================================================

export interface PreCleanStep1Result {
  text: string;
  strippedLike: boolean;
  strippedRepeat: boolean;
  strippedSticker: boolean;
  modified: boolean;
}

/**
 * Step 01 Mandatory Pre-Cleaning (runs FIRST before any noise filter, dedup, entity extraction, or LLM):
 * 1. Strips invisible unicode hair/zero-width spaces & variation selectors.
 * 2. Unconditionally strips platform bracketed emoji/sticker codes like [打call了], [我不理解], [666啊], 【狗头】.
 * 3. Unconditionally strips repeat-merge counters like "x 4", "× 22", "X6", "* 3", "(×12)".
 * 4. Strips like counters like "♡17", "♥759", "👍5", "123赞", "(1.2万赞)", trailing like numbers.
 */
export function preCleanStep1Text(
  raw: string,
  options: { stripLikes?: boolean } = {}
): PreCleanStep1Result {
  const stripLikes = options.stripLikes !== false;
  // Normalize invisible unicode spaces (hair space \u200A, zero-width, variation selectors \uFE0E/\uFE0F)
  const base = String(raw || '')
    .replace(/[\u2000-\u200F\u2028-\u202F\uFE0E\uFE0F\uFEFF\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let text = base;
  let strippedSticker = false;
  let strippedRepeat = false;
  let strippedLike = false;

  // Iteratively strip stickers, repeat counts, and like counts (e.g. "[打call了] 小黑好可爱 x 4 ♡17")
  for (let pass = 0; pass < 4; pass++) {
    const passStart = text;

    // 1. Platform bracketed emoji / sticker codes: [打call了], [我不理解], [666啊], [doge], [打卡-打], 【微笑】
    const afterSticker = text
      .replace(/\[[^\]\r\n]{1,18}\]/g, ' ')
      .replace(/【[^】\r\n]{1,10}】/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (afterSticker !== text) {
      strippedSticker = true;
      text = afterSticker;
    }

    // 2. Repeat-merge counters from platforms/danmu_api: "x 4", "× 22", "X6", "* 3", "(x4)", "（×12）"
    const afterRepeat = text
      .replace(/\s*[（(]\s*[xX×\*]\s*\d{1,5}\s*[）)]\s*/g, ' ')
      .replace(/(?:^|\s+)[xX×\*]\s*\d{1,5}(?=\s|$|[♡♥❤👍🔥])/g, ' ')
      .replace(/(?<=[\u4e00-\u9fa5!！?？。~～])\s*[xX×]\s*\d{1,5}(?=\s|$|[♡♥❤👍🔥])/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (afterRepeat !== text) {
      strippedRepeat = true;
      text = afterRepeat;
    }

    // 3. Like counters: "♡17", "♥759", "❤ 23", "👍5", "(128赞)", "1.2万赞", "点赞999", trailing standalone numbers
    if (stripLikes) {
      const afterLike = text
        .replace(
          /\s*[（(]?\s*(?:♡|♥|❤|👍|🔥|赞|点赞数?|获赞)\s*[：:]?\s*\d+(?:\.\d+)?\s*[wW万kK+]?\s*[）)]?\s*/g,
          ' '
        )
        .replace(
          /\s*[（(]?\s*\d+(?:\.\d+)?\s*[wW万kK]?\s*(?:赞|点赞|次赞|人赞|个赞)\s*[）)]?\s*$/g,
          ''
        )
        .replace(/\s*(?:♡|♥|❤|👍)+\s*$/g, '')
        .replace(/\s*(?:赞|顶)\s*\+\s*\d+\s*$/g, '')
        .replace(/\s+\d+(?:\.\d+)?\s*[wW万kK]\s*$/g, '')
        .replace(/(?<=[\u4e00-\u9fa5!！?？。~～])\s+\d{2,7}\s*$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (afterLike !== text) {
        strippedLike = true;
        text = afterLike;
      }
    }

    if (text === passStart) break;
  }

  return {
    text,
    strippedLike,
    strippedRepeat,
    strippedSticker,
    modified: strippedLike || strippedRepeat || strippedSticker,
  };
}

export function stripLikeCountDetailed(raw: string): {
  text: string;
  strippedLike: boolean;
} {
  const res = preCleanStep1Text(raw, { stripLikes: true });
  return {
    text: res.text,
    strippedLike: res.strippedLike || res.strippedRepeat || res.strippedSticker,
  };
}

export function stripLikeCountAndNoise(raw: string): string {
  return preCleanStep1Text(raw, { stripLikes: true }).text;
}

function normalizeForComparison(text: string): string {
  return text
    .toLowerCase()
    // Compress repeated single chars: 哈哈哈哈哈 -> 哈哈
    .replace(/(.)\1{2,}/g, '$1$1')
    .replace(/[，。！？、；：""''（）()【】\[\]~～…·,.!?;:\s]/g, '');
}

function getBigrams(norm: string): Set<string> {
  const set = new Set<string>();
  const chars = Array.from(norm);
  if (chars.length <= 1) {
    if (chars.length === 1) set.add(chars[0]);
    return set;
  }
  for (let i = 0; i < chars.length - 1; i++) {
    set.add(chars[i] + chars[i + 1]);
  }
  return set;
}

export function bigramJaccard(a: string, b: string): number {
  const na = normalizeForComparison(a);
  const nb = normalizeForComparison(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const sa = getBigrams(na);
  const sb = getBigrams(nb);
  let inter = 0;
  for (const g of sa) {
    if (sb.has(g)) inter++;
  }
  const union = sa.size + sb.size - inter;
  return union > 0 ? inter / union : 0;
}

function longestCommonSubstringRatio(a: string, b: string): number {
  const na = normalizeForComparison(a);
  const nb = normalizeForComparison(b);
  if (!na || !nb) return 0;
  const lenA = na.length;
  const lenB = nb.length;
  const minLen = Math.min(lenA, lenB);
  if (minLen === 0) return 0;
  // Cap DP size for speed
  const sA = na.slice(0, 64);
  const sB = nb.slice(0, 64);
  let prev = new Uint16Array(sB.length + 1);
  let curr = new Uint16Array(sB.length + 1);
  let best = 0;
  for (let i = 1; i <= sA.length; i++) {
    for (let j = 1; j <= sB.length; j++) {
      if (sA[i - 1] === sB[j - 1]) {
        curr[j] = prev[j - 1] + 1;
        if (curr[j] > best) best = curr[j];
      } else {
        curr[j] = 0;
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  return best / Math.min(sA.length, sB.length);
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

interface Stage1FilterOptions {
  filterPlatformTerms: boolean;
  filterIptvNonCompliant: boolean;
  customBlockwords: string[];
}

function classifyStage1Noise(
  text: string,
  hadLikeStripped: boolean,
  opts: Stage1FilterOptions
):
  | { isNoise: false }
  | {
      isNoise: true;
      category: 'like_only' | 'platform_term' | 'iptv_noncompliant' | 'spam_noise';
      reason: string;
    } {
  if (!text) {
    return {
      isNoise: true,
      category: hadLikeStripped ? 'like_only' : 'spam_noise',
      reason: hadLikeStripped ? '仅包含点赞数标记，剥离后为空' : '空白无效弹幕',
    };
  }
  const core = text.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
  if (core.length < 2) {
    return {
      isNoise: true,
      category: hadLikeStripped ? 'like_only' : 'spam_noise',
      reason: hadLikeStripped ? '剥离点赞数后无有效文本' : '有效字数不足 2 字',
    };
  }
  if (/^\d+$/.test(core) || /^(?:\+1|加一|点赞|赞|已赞|给赞|666+|233+)$/i.test(core)) {
    return {
      isNoise: true,
      category: 'like_only',
      reason: '纯数字或纯点赞/无意义附和文本',
    };
  }
  if (opts.customBlockwords.length > 0) {
    const lower = text.toLowerCase();
    for (const bw of opts.customBlockwords) {
      if (lower.includes(bw.toLowerCase())) {
        return {
          isNoise: true,
          category: 'iptv_noncompliant',
          reason: `命中自定义屏蔽词「${bw}」`,
        };
      }
    }
  }
  if (opts.filterIptvNonCompliant) {
    for (const rule of IPTV_NONCOMPLIANT_PATTERNS) {
      if (rule.re.test(text)) {
        return {
          isNoise: true,
          category: 'iptv_noncompliant',
          reason: rule.label,
        };
      }
    }
  }
  if (opts.filterPlatformTerms) {
    for (const rule of PLATFORM_TERM_PATTERNS) {
      if (rule.re.test(text)) {
        return {
          isNoise: true,
          category: 'platform_term',
          reason: rule.label,
        };
      }
    }
    if (CHECKIN_SPAM_RE.test(text)) {
      return {
        isNoise: true,
        category: 'platform_term',
        reason: '平台打卡/前排/签到类水军弹幕',
      };
    }
  }
  if (AD_OR_SPAM_PATTERNS.some((re) => re.test(text)) || /^(.)\1{4,}$/.test(core)) {
    return {
      isNoise: true,
      category: 'spam_noise',
      reason: '纯数字或重复字符刷屏噪声',
    };
  }
  return { isNoise: false };
}

const ENTITY_EXTRA_STOP_RE =
  /^(也太|太好|好可|太可|直接|眼泪|眼睛|眼神|表情|声音|衣服|家里|府里|小孩|孩子|丫头|奴婢|主子|母亲|父亲|奶奶|爷爷|爹娘|其实|根本|完全|实在|确实|简直|原来|突然|终于|开始|出来|进去|起来|下去|回来|回去|过来|过去|好像|大概|应该|肯定|一定|必须|不要|不能|不会|不是|没有|已经|一直|一起|一下|一点|一样|不过|虽然|但是|因为|所以|如果|只要|只有|而且|或者|甚至|难道|到底|毕竟|反正|总之|结果|后来|以前|以后|现在|刚才|马上|立刻|赶紧|赶快|千万|真的|真是|真好|挺好|蛮好|不错|可以|厉害|绝了|好绝|太绝|好棒|太棒|好苦|太苦|好狠|太狠|好爱|太爱|好嗑|太嗑|好笑|好哭|哭戏|演技|颜值|原声|配音|镜头|画面|滤镜|特效|配乐|音乐|剧情|编剧|导演|剧组|细节|伏笔|反转|质感|仪态|气质|状态|审美|看见|看到|听见|听到|明白|理解|以为|希望|想要|喜欢|讨厌|害怕|担心|开心|难过|生气|感动|惊讶|期待|人家|女人|男人|姑娘|公子|少爷|小姐|夫人|老爷|大人|太后|皇上|王爷|世子|丫鬟|管家|大夫|师傅|师父|女主|男主|反派|配角|主角|电影|动漫|动画|番剧|更新|看完|刷完|补课|重温|打卡|留名|作者|催更|战记|系列|欢迎|收看|彩蛋|时长|电影票|声优|有生之年|有生|生之|之年|年系|比命长|大电影|大电|剧场版|完电|完电影|欢迎收|作者比|者比命|者比|比命|命长|来看|重看|再看|卡留名|黑战记|小黑战|动漫来|电影来|第一集|第一话|大结局|片头曲|片尾曲|主题曲|背景音|太可爱|好可爱|这么可爱|好喜欢|太喜欢|太好听|太好看|回忆杀|童年回忆|神作|国漫之光|国漫)$/;

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract intact proper-noun seeds from work title (e.g. "罗小黑战记(2011)【2D动漫】from tencent" -> "罗小黑", "罗小黑战记")
 */
function extractTitleEntitySeeds(title: string | undefined): string[] {
  if (!title) return [];
  const cleaned = title
    .replace(/from\s+[a-z0-9_-]+/gi, ' ')
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/[【\[][^】\]]*[】\]]/g, ' ')
    .replace(/第[一二三四五六七八九十\d]+[季部话集篇]/g, ' ')
    .replace(/(?:大电影|剧场版|TV版|国漫|日漫|动漫|动画|电视剧|电影|番剧|全集)/g, ' ')
    .trim();

  const seeds: string[] = [];
  const cjkChunks = cleaned.match(/[\u4e00-\u9fa5]{2,10}/g) || [];
  for (const chunk of cjkChunks) {
    if (!ENTITY_STOPWORDS.has(chunk) && !ENTITY_EXTRA_STOP_RE.test(chunk)) {
      if (chunk.length <= 6 && !seeds.includes(chunk)) {
        seeds.push(chunk);
      }
      // Strip common work-title suffixes like "战记"/"传"/"记"/"物语"/"之战" to recover intact protagonist name (e.g. "罗小黑战记" -> "罗小黑")
      const stem = chunk
        .replace(/(?:战记|物语|外传|前传|后传|正传|秘传|传奇|奇缘|风云|纪事|实录|之战|之谜|记|传)$/g, '')
        .trim();
      if (
        stem.length >= 2 &&
        stem.length <= 6 &&
        stem !== chunk &&
        !ENTITY_STOPWORDS.has(stem) &&
        !ENTITY_EXTRA_STOP_RE.test(stem) &&
        !seeds.includes(stem)
      ) {
        seeds.push(stem);
      }
    }
  }
  return seeds;
}

/**
 * Compute true standalone occurrences of a shorter term `sub` NOT covered by any longer candidate `longerList`
 * (e.g. "罗小" inside "罗小黑" -> standaloneCount === 0, whereas "小黑" outside "罗小黑" -> standaloneCount > 0!).
 */
function countStandaloneOccurrences(
  sub: string,
  longerList: string[],
  texts: string[]
): number {
  const covering = longerList.filter((L) => L.length > sub.length && L.includes(sub));
  if (covering.length === 0) {
    let total = 0;
    for (const t of texts) {
      if (t.includes(sub)) total++;
    }
    return total;
  }
  const coverRe = new RegExp(
    covering
      .sort((a, b) => b.length - a.length)
      .map(escapeRegExp)
      .join('|'),
    'g'
  );
  let standalone = 0;
  for (const t of texts) {
    if (!t.includes(sub)) continue;
    const masked = t.replace(coverRe, ' ');
    if (masked.includes(sub)) standalone++;
  }
  return standalone;
}

const ENTITY_GLUE_SUBSTR_RE =
  /(?:好可|太可|可爱|真可|好萌|太萌|欢迎|收看|作者|比命|命长|真好|太好|好喜|太喜|喜欢|好帅|太帅|好美|太美|好听|好看|好笑|笑死|泪目|破防|催更|更新|补课|重温|看完|刷完|电影|动漫|动画|番剧|有生|生之|之年|第一|第二|第三|居然|竟然|真的|真是|原来|突然|终于|为什么|怎么|什么|么知|知道|名字|忘记|记得|重刷|完结|就是|不是|没有|已经|一直|一起|一下|一点|一样|我们|你们|他们|大家|哈哈|啊啊|呜呜|呜啦|与作|这剧|这部|这个|那个)/;

export interface ProperNounSanitizeOptions {
  /** Entities recalled from show encyclopedia knowledge; exempt from strict stop/glue pruning */
  protectedEntities?: string[];
  /** Explicit non-noun high-freq phrases rejected by LLM audit */
  rejectedEntities?: string[];
  /** If false, keep protectedEntities even when they don't appear verbatim in this episode */
  requireAppearance?: boolean;
}

/**
 * Anti-fragmentation sanitizer applied to BOTH rule-extracted AND AI-discovered proper-noun lists.
 */
export function sanitizeProperNounWhitelist(
  candidates: string[],
  texts: string[],
  customEntities: string[],
  title?: string,
  options: ProperNounSanitizeOptions = {}
): string[] {
  const customSet = new Set(customEntities);
  const protectedSet = new Set(options.protectedEntities || []);
  const rejectedSet = new Set(options.rejectedEntities || []);
  const requireAppearance = options.requireAppearance !== false;
  const titleSeeds = extractTitleEntitySeeds(title);

  // Deduplicate & strip invalid stop phrases (custom & show-encyclopedia entries are prioritized)
  const unique: string[] = [];
  for (const raw of [...customEntities, ...(options.protectedEntities || []), ...titleSeeds, ...candidates]) {
    const w = String(raw || '').trim();
    if (w.length < 2 || w.length > 14) continue;
    if (unique.includes(w)) continue;
    if (!customSet.has(w)) {
      if (rejectedSet.has(w)) continue;
      if (ENTITY_STOPWORDS.has(w) || ENTITY_EXTRA_STOP_RE.test(w)) continue;
      if (!protectedSet.has(w)) {
        if (!titleSeeds.includes(w) && ENTITY_GLUE_SUBSTR_RE.test(w)) continue;
        if (!titleSeeds.includes(w) && /[的了是在有和与就都很太把被给么吗呢]/u.test(w)) continue;
        if (
          /^[的了是我你他她在有和与就都不一这那啊呀吧呢吗哦哈嗯哇哎哟也太真很超好最挺蛮都还又再已把被给向往从跟对看刷刚次为迎么]/u.test(
            w
          )
        ) {
          continue;
        }
        if (
          /[的了是我你他她在有和与就都不啊呀吧呢吗哦哈嗯哇哎哟太真很着过得地来完可萌帅美好看什收道字]/u.test(
            w[w.length - 1] || ''
          )
        ) {
          continue;
        }
      }
    }
    unique.push(w);
  }

  // Count total document occurrences for each candidate
  const docFreq = new Map<string, number>();
  for (const w of unique) {
    let count = 0;
    for (const t of texts) {
      if (t.includes(w)) count++;
    }
    docFreq.set(w, count);
  }

  // Keep custom entries unconditionally; protected show entities stay if requireAppearance=false
  const activePool = unique.filter((w) => {
    if (customSet.has(w)) return true;
    const freq = docFreq.get(w) || 0;
    if (protectedSet.has(w)) return requireAppearance ? freq >= 1 : true;
    if (titleSeeds.includes(w)) return freq >= 2;
    return freq >= 1;
  });

  const minStandalone = Math.max(3, Math.floor(texts.length * 0.005));

  // Eliminate any shorter fragment `w` whose occurrences are mostly swallowed by a longer intact entity `L`
  const nonFragmented = activePool.filter((w) => {
    if (customSet.has(w)) return true;
    const parents = activePool.filter(
      (L) =>
        L.length > w.length &&
        L.includes(w) &&
        (docFreq.get(L) || 0) >= 2
    );
    if (parents.length === 0) return true;

    const totalCount = docFreq.get(w) || 0;
    if (protectedSet.has(w) && totalCount === 0 && !requireAppearance) return true;
    const standalone = countStandaloneOccurrences(w, parents, texts);

    if (standalone < minStandalone) return false;
    if (totalCount > 0 && standalone / totalCount < 0.35) return false;
    return true;
  });

  // Sort: custom first, then by weighted frequency (preferring intact 3-4 char entities)
  const customKept = nonFragmented.filter((w) => customSet.has(w));
  const autoKept = nonFragmented
    .filter((w) => !customSet.has(w))
    .sort((a, b) => {
      const bonusA = titleSeeds.includes(a) || protectedSet.has(a) ? 1.5 : 1;
      const bonusB = titleSeeds.includes(b) || protectedSet.has(b) ? 1.5 : 1;
      const lenBonusA = a.length >= 3 ? 1.45 : 1;
      const lenBonusB = b.length >= 3 ? 1.45 : 1;
      return (
        (docFreq.get(b) || 0) * lenBonusB * bonusB -
        (docFreq.get(a) || 0) * lenBonusA * bonusA
      );
    });

  return [...customKept, ...autoKept].slice(0, 36);
}

/**
 * Extract raw high-frequency CJK n-gram candidates with frequency counts so the LLM can
 * audit which ones are true proper nouns vs repeated everyday phrases (e.g. "么知道", "名字").
 */
function extractHighFreqNgramCandidates(
  texts: string[],
  limit = 32
): Array<{ term: string; count: number }> {
  const freq = new Map<string, number>();
  const cjkBlockRe = /[\u4e00-\u9fa5]{2,}/g;
  for (const t of texts) {
    const seenInComment = new Set<string>();
    const blocks = t.match(cjkBlockRe) || [];
    for (const block of blocks) {
      const chars = Array.from(block);
      for (const n of [4, 3, 2]) {
        for (let i = 0; i <= chars.length - n; i++) {
          const gram = chars.slice(i, i + n).join('');
          if (ENTITY_STOPWORDS.has(gram) || ENTITY_EXTRA_STOP_RE.test(gram)) continue;
          if (/^[的了是我你他她在有和就都不一这那啊呀吧呢吗哦哈嗯哇哎哟也太真很超好最挺蛮都还又再已把被给向往从跟对看刷么]/u.test(gram)) continue;
          if (/[的了是我你他她在有和就都不啊呀吧呢吗哦哈嗯哇哎哟太真很着过得地来完]$/u.test(gram)) continue;
          seenInComment.add(gram);
        }
      }
    }
    for (const gram of seenInComment) {
      freq.set(gram, (freq.get(gram) || 0) + 1);
    }
  }

  const minCount = Math.max(3, Math.floor(texts.length * 0.005));
  return Array.from(freq.entries())
    .filter(([word, count]) => count >= (word.length >= 3 ? Math.max(3, Math.floor(minCount * 0.7)) : minCount))
    .sort((a, b) => {
      const scoreA = a[1] * (a[0].length >= 3 ? 1.6 : 1);
      const scoreB = b[1] * (b[0].length >= 3 ? 1.6 : 1);
      return scoreB - scoreA;
    })
    .slice(0, limit)
    .map(([term, count]) => ({ term, count }));
}

/**
 * Extract high-frequency character/proper-noun entities + title seeds + merge user whitelist
 * with strict standalone-count anti-fragmentation (used as offline/rules-only fallback).
 */
export function extractLockedEntities(
  texts: string[],
  customEntitiesText: string,
  title?: string
): string[] {
  const custom = (customEntitiesText || '')
    .split(/[,，、;\n\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 14);

  const titleSeeds = extractTitleEntitySeeds(title);
  const rawCandidates = extractHighFreqNgramCandidates(texts, 48).map((c) => c.term);

  return sanitizeProperNounWhitelist(
    [...titleSeeds, ...rawCandidates],
    texts,
    custom,
    title
  ).slice(0, 24);
}

/**
 * Pure-rule intent & emotion inference (used in Stage 3 for B/C tiers and as Stage 4 fallback)
 */
function inferRuleEventCard(
  texts: string[],
  lockedEntities: string[]
): EventCard {
  const joined = texts.join(' ');
  const rep = texts[0] || '';

  // Emotion detection
  let emotion: EventEmotion = '平静';
  let strength = 2;
  if (/(气死|可恶|无耻|讨厌|恶心|打死|活该|坏人|贱|滚|拳头硬|来气|过分|太坏|欺负)/.test(joined)) {
    emotion = '愤怒';
    strength = 4;
  } else if (/(哭死|泪目|破防|好虐|心疼|好惨|太惨|难受|刀|悲伤|扎心|好苦|想哭)/.test(joined)) {
    emotion = '悲伤';
    strength = 4;
  } else if (/(感动|暖心|好暖|泪奔|真挚|好感动|温柔|守护|救赎)/.test(joined)) {
    emotion = '感动';
    strength = 4;
  } else if (/(吓死|紧张|屏住呼吸|小心|别被发现|快跑|大事不妙|压迫感|害怕|危险|悬)/.test(joined)) {
    emotion = '紧张';
    strength = 4;
  } else if (/(卧槽|居然|竟然|没想到|反转|好家伙|天哪|我的天|惊了|炸裂|绝了|震惊)/.test(joined)) {
    emotion = '惊讶';
    strength = 4;
  } else if (/(为什么|为啥|啥意思|怎么回事|是谁|难道|是不是|没看懂|\?|？)/.test(joined)) {
    emotion = '疑惑';
    strength = 3;
  } else if (/(笑死|哈哈|笑喷|离谱|吐槽|无语|搞笑|沙雕|憋笑|神金|抽象)/.test(joined)) {
    emotion = texts.some((t) => /(离谱|无语|抽象|编剧)/.test(t)) ? '吐槽' : '开心';
    strength = 3;
  } else if (/(好美|好帅|颜值|太美|太帅|好甜|好嗑|可爱|喜欢|圈粉|爱了|神颜|气质|仪态)/.test(joined)) {
    emotion = '喜爱';
    strength = 3;
  } else if (/(期待|高能|坐等|快点|来了|重头戏|后面|打脸|反杀)/.test(joined)) {
    emotion = '期待';
    strength = 3;
  }

  // Target detection
  let target: EventTarget = '剧情';
  if (/(bgm|配乐|音乐|插曲|主题曲|片头|片尾|歌名|好听|音效)/i.test(joined)) {
    target = '音乐';
  } else if (/(镜头|画面|滤镜|特效|构图|服化道|造型|衣服|质感|布景|色调|转场)/.test(joined)) {
    target = '画面';
  } else if (/(演技|演员|原声|配音|台词功底|演得|眼神戏|松弛|哭戏)/.test(joined)) {
    target = '演员';
  } else if (/(台词|这句话|说得好|说话|金句)/.test(joined)) {
    target = '台词';
  } else if (lockedEntities.length > 0 || /(女主|男主|小姐|少爷|老爷|夫人|反派|丫鬟)/.test(joined)) {
    target = '角色';
  }

  // Assertion detection
  let assertion: EventAssertion = 'reaction';
  if (/[？?]|(为什么|为啥|怎么回事|是谁|难道|是不是|什么意思|哪里)/.test(joined)) {
    assertion = 'question';
  } else if (/(感觉|应该|可能|猜|估计|伏笔|莫非|好像|怕不是)/.test(joined)) {
    assertion = 'guess';
  } else if (/(真不错|真好|演得好|好看|不好看|太水|拖沓|降智|优秀)/.test(joined)) {
    assertion = 'opinion';
  } else if (/(笑死|离谱|好家伙|真有你的|大可不必|这也能)/.test(joined)) {
    assertion = 'sarcasm';
  } else if (texts.length >= 4 && lockedEntities.length > 0) {
    assertion = 'fact';
  } else {
    assertion = 'emotion';
  }

  // Boost strength for hot clusters
  if (texts.length >= 6) strength = Math.min(5, strength + 1);

  const entityPrefix = lockedEntities.length > 0 ? `${lockedEntities[0]}相关` : '';
  const snippet = rep.slice(0, 14);
  const event = `${entityPrefix}${target}${emotion}：${snippet}`.slice(0, 24);

  return {
    event,
    emotion,
    emotion_strength: strength,
    target,
    assertion,
    named_entities: lockedEntities.slice(0, 4),
  };
}

// ============================================================
// Stage 3 Template Renderer
// ============================================================

function renderTemplatesForMoment(
  card: EventCard,
  count: number,
  seed: number,
  usedGlobalTexts: Set<string>
): string[] {
  const emotionGroup = TEMPLATE_POOL[card.emotion] || TEMPLATE_POOL['平静'];
  const candidates = [
    ...(emotionGroup[card.target] || []),
    ...(emotionGroup['剧情'] || []),
    ...(emotionGroup['其他'] || []),
  ];

  const primaryEntity = card.named_entities[0] || '';
  const picked: string[] = [];

  for (let i = 0; i < candidates.length && picked.length < count; i++) {
    const rawTpl = candidates[(seed + i) % candidates.length];
    if (rawTpl.includes('{entity}') && !primaryEntity) continue;
    const filled = rawTpl.replace(/\{entity\}/g, primaryEntity).trim();
    if (!filled || filled.length > 40) continue;
    if (picked.includes(filled)) continue;
    // Prefer globally fresh phrasing; allow reuse only if pool is small
    if (usedGlobalTexts.has(filled) && i < candidates.length - 2) continue;
    picked.push(filled);
    usedGlobalTexts.add(filled);
  }

  // Fallback if all templates required {entity}
  if (picked.length === 0) {
    const fallbackPool = emotionGroup['其他'] || TEMPLATE_POOL['平静']['其他'];
    const fb = fallbackPool[seed % fallbackPool.length];
    picked.push(fb);
    usedGlobalTexts.add(fb);
  }

  return picked;
}

// ============================================================
// Stage 0.5 / Stage 2 / Stage 4 Fixed Cacheable Prompts
// ============================================================

const STRATEGY_SYSTEM_PROMPT = `你是资深的影视动漫百科编辑与弹幕数据清洗架构师。请严格按以下两步分析本集作品并构建精准的专有名词库：

【第一步：基于作品百科知识预填专有名词库（show_encyclopedia_entities）】
根据作品名（title）和集名（episode），先调取你对该作品的完整知识，列出本作品的核心角色全名与公认简称/外号、主要配音演员/主创、核心地点/门派/组织、标志性道具/技能/作品名（最多24个）。
- 例：《罗小黑战记》可列出 ["罗小黑","小黑","罗小白","小白","山新","木头","MTJJ","皇受","比丢","谛听","老君","无限","风息","阿根","哥哥","妖灵会馆","天明珠","嘿咻","蓝溪镇"] 等完整专有名词。

【第二步：审核本集弹幕高频候选词（verified_danmu_entities & rejected_non_entities）】
结合输入的 high_freq_candidates（本集高频词统计）与 sampled_comments（抽样弹幕），逐一甄别：
- 只有真正属于“人名/角色名/昵称/声优演员名/地名/组织名/作品名/道具技能名/梗专名”的词，才可补充进 verified_danmu_entities（最多12个）；
- 凡是普通名词、动词短语、日常口语、残缺切词（例如“名字”“么知道”“不知道”“忘记”“重刷”“电影”“声音”“第一集”“画风”“罗小”“作者比命”等），哪怕出现频次很高，也**绝对禁止**进入专有名词库，请把被你排除的典型高频非专名放入 rejected_non_entities！
- 严禁把完整人名切残（例如绝对禁止出现“罗小”“许兰”这类残词）。

仅输出一个合法 JSON 对象（不要任何多余说明），必须包含以下字段：
- genre: 只能从 ["anime", "costume", "modern"] 中选 1 个
- genre_reason: 12~30字中文简短说明判定理由与弹幕特点
- show_encyclopedia_entities: 字符串数组（第一步检索到的本作品核心专有名词库，完整无残词）
- verified_danmu_entities: 字符串数组（第二步从高频弹幕中甄别补充的真正专有名词，严禁普通词/短语）
- rejected_non_entities: 字符串数组（第二步从高频候选中排除的非专有名词，如“名字”“么知道”等）
- window_sec: 14~28 的整数，建议滑动时间窗口秒数（快节奏动画建议16~18，现代剧18~22，古装权谋22~26）`;

const LLM_CLUSTER_SYSTEM_PROMPT = `你是弹幕语义聚合专家。用户会给出若干时间相近的弹幕微簇（含 id、time、text），请把“针对同一画面/同一剧情点/同一角色反应、但用词不同”的微簇合并到一起。
要求：
1. 仅输出合法 JSON 数组：[{"block_id":"B1","merge_groups":[["M0001","M0004"],["M0002","M0003","M0005"]]}]。
2. 只合并确实在同一时间段且语义高度同源的微簇；无需合并的孤立微簇不要放进 merge_groups。
3. 每个微簇 ID 在同一块内最多出现一次，严禁编造不存在的 ID。`;

const CREATION_SYSTEM_PROMPT = `你是资深影视动漫弹幕创作者。请根据“作品背景”“事件卡”“允许使用的专有名词白名单”与参考原弹幕，站在真实追剧观众视角**从零原创**紧扣当前画面与讨论焦点的口语化短弹幕（像普通观众自然发弹幕，不要刻意提及“客厅”“全家”“大屏”等词）。

六条不可违背铁律：
1. 紧扣具体内容（最重要！）：每条原创弹幕必须**直接回应 event_card 与 reference_only_do_not_copy 中观众真正在聊的具体细节、情绪、梗或槽点**（例如观众在聊“忘记前面剧情了”，就围绕“差点把前情忘光了”自然发挥；观众在夸某角色可爱或吐槽某细节，就紧扣那个点写）。**绝对禁止**写放之四海而皆准的万能空话/模板腔（如“这段日常节奏挺舒服的”“慢慢看挺耐品的”“先喘口气后面估计要起风波”“节奏刚刚好”等与当前内容无关的废话）！
2. 原创而非照抄换词：严禁直接照搬原句或仅替换一两个字，必须彻底换一种自然口语表达方式重构，降低字面重合度。
3. 断言守恒：
   - assertion=question 时，弹幕必须保留疑问/好奇语气（如“到底”“吗”“吧”“怎么回事”“？”），严禁给出确定答案或剧透！
   - assertion=guess 时，必须保留猜测语气（如“感觉”“八成”“莫非”“难道”），严禁下绝对定论！
4. 严禁 AI 书面腔与剧评味：禁止出现“这一幕”“令人”“扣人心弦”“令人动容”“值得深思”“引人深思”“总而言之”“展现了”“刻画了”“命运的齿轮”“情感共鸣”等书面语，每条控制在 4~22 字，像真人随手发的口语短句。
5. 实体白名单与合规：涉及具体人名/专有名词时，只能使用该组 allowed_entities 中给出的词；严禁出现任何平台特征词（如“一键三连”“关注”“追番”“投币”“B站”“大会员”“VIP”“打卡”“热搜”“考古”）、点赞数字、交互词（如“倍速”“进度条”“关弹幕”“空降”）或低俗脏话！
6. 风格多样自然：同一组多条弹幕要角度各异，涵盖自然口语反应、简短情绪感叹、轻度玩梗吐槽、细节观察等，不要句式雷同。

输出格式：仅输出合法 JSON 数组，格式为 [{"id":"组ID","comments":["弹幕1","弹幕2",...]}]。`;

const INTENT_AND_CREATE_SYSTEM_PROMPT = `你是资深的影视动漫弹幕编辑与原生弹幕创作者。请一次性为输入的每组原始弹幕完成两件事：
A. 精准归纳当前时间点的“观影事件卡”（说清观众真正在聊的具体画面、台词、角色细节、笑点或心情，严禁写“剧情平静”“节奏舒服”这类空泛词）。
B. 紧扣该事件卡与原始弹幕讨论焦点，站在真实追剧观众视角**从零原创**指定数量的口语化短弹幕（像普通观众自然发弹幕，不要刻意提及“客厅”“全家”“大屏”等词）。

六条不可违背铁律：
1. 紧扣具体内容（最重要！）：每条原创弹幕必须直接回应当前组观众真正在聊的具体细节、台词、梗或槽点（如聊角色可爱、聊配音、聊忘记前情、吐槽某动作），**绝对禁止**写万能空话/模板腔（如“这段日常节奏挺舒服的”“慢慢看挺耐品的”“先喘口气后面估计要起风波”等与画面无关的废话）！
2. 彻底换表达原创：严禁照抄原句或仅替换一两个词，必须换一种自然口语重构，显著降低字面重合度。
3. 断言守恒：
   - 原弹幕在提问/疑惑时 assertion 必须标为 question，生成弹幕必须保持疑问好奇语气（如“到底”“吗”“怎么回事”“？”），严禁剧透或给确定答案！
   - 原弹幕在猜测时 assertion 必须标为 guess，生成弹幕必须保留猜测语气（如“感觉”“八成”“莫非”“难道”），严禁下定论！
4. 严禁 AI 书面腔与剧评味：禁用“这一幕”“令人”“扣人心弦”“值得深思”“展现了”“刻画了”“情感共鸣”等书面语，每条 4~22 字，像真人随手发的短弹幕。
5. 专有名词与合规：named_entities 与弹幕中提及的人名/道具/专名只能取自当前组 allowed_entities 或原弹幕中真实出现的真正专有名词（严禁编造跨场角色，严禁把“名字”“么知道”等非专名放入）；严禁出现平台词（一键三连/关注/追番/投币/B站/大会员/VIP/打卡/考古/热搜）、点赞数、交互词（倍速/进度条/空降/关弹幕）或低俗用语。
6. 仅输出合法 JSON 数组，不要输出任何额外说明。数组每项格式：
[{"id":"组ID","event":"8~18字具体事件","emotion":"开心|惊讶|感动|愤怒|吐槽|紧张|期待|喜爱|疑惑|悲伤|平静","emotion_strength":3,"target":"剧情|角色|演员|画面|音乐|台词|其他","assertion":"fact|question|guess|reaction|opinion|sarcasm|emotion","named_entities":["专名"],"comments":["原创弹幕1","原创弹幕2"]}]`;

// ============================================================
// Stage 4.3 Five-Gate Machine Audit
// ============================================================

export interface AuditCandidateResult {
  passed: boolean;
  gateFailed?:
    | 'gate1Similarity'
    | 'gate2Drift'
    | 'gate3Assertion'
    | 'gate4AiTone'
    | 'gate5EntityOrLen';
  reason?: string;
}

export interface AuditOptions {
  maxJaccard?: number;
  maxLength?: number;
  filterPlatformTerms?: boolean;
  filterIptvNonCompliant?: boolean;
  customBlockwords?: string[];
}

export function auditCandidateComment(
  candidate: string,
  sourceTexts: string[],
  card: EventCard,
  allowedEntities: string[],
  allEpisodeEntities: string[],
  auditOpts: AuditOptions = {}
): AuditCandidateResult {
  const { text } = stripLikeCountDetailed(candidate);
  const maxLen = Math.max(12, Math.min(60, auditOpts.maxLength ?? 28));
  const maxJac = Math.max(0.22, Math.min(0.75, auditOpts.maxJaccard ?? 0.42));
  const maxLcs = Math.min(0.82, maxJac + 0.14);

  // Gate 5a: Length & basic validity
  const chars = Array.from(text);
  if (chars.length < 2 || chars.length > maxLen) {
    return {
      passed: false,
      gateFailed: 'gate5EntityOrLen',
      reason: `字数不合规(${chars.length}字，需2~${maxLen}字)`,
    };
  }

  // Gate 5b: IPTV big-screen compliance, platform-feature & custom blockword guard
  if (auditOpts.customBlockwords && auditOpts.customBlockwords.length > 0) {
    const lower = text.toLowerCase();
    for (const bw of auditOpts.customBlockwords) {
      if (lower.includes(bw.toLowerCase())) {
        return {
          passed: false,
          gateFailed: 'gate5EntityOrLen',
          reason: `命中自定义屏蔽词「${bw}」`,
        };
      }
    }
  }
  if (auditOpts.filterIptvNonCompliant !== false) {
    for (const rule of IPTV_NONCOMPLIANT_PATTERNS) {
      if (rule.re.test(text)) {
        return {
          passed: false,
          gateFailed: 'gate5EntityOrLen',
          reason: `大屏合规拦截：${rule.label}`,
        };
      }
    }
  }
  if (auditOpts.filterPlatformTerms !== false) {
    for (const rule of PLATFORM_TERM_PATTERNS) {
      if (rule.re.test(text)) {
        return {
          passed: false,
          gateFailed: 'gate5EntityOrLen',
          reason: `平台特征词拦截：${rule.label}`,
        };
      }
    }
  }

  // Gate 4: Anti-AI written tone, cliché, and field-leak
  if (AI_SLOP_PATTERNS.some((re) => re.test(text))) {
    return {
      passed: false,
      gateFailed: 'gate4AiTone',
      reason: `命中AI书面腔或字段泄漏("${text.slice(0, 14)}")`,
    };
  }
  const punctuationCount = (text.match(/[，。；：,.;:]/g) || []).length;
  if (punctuationCount >= 3) {
    return {
      passed: false,
      gateFailed: 'gate4AiTone',
      reason: '多句标点堆叠，偏剧评书面风',
    };
  }

  // Gate 5c: Hallucinated entity guard (reject mentions of OTHER episode entities not allowed in this cluster)
  const allowedSet = new Set([...allowedEntities, ...card.named_entities]);
  for (const epEnt of allEpisodeEntities) {
    if (epEnt.length < 2) continue;
    if (text.includes(epEnt)) {
      const isAllowed =
        allowedSet.has(epEnt) ||
        Array.from(allowedSet).some((a) => a.includes(epEnt) || epEnt.includes(a));
      if (!isAllowed) {
        return {
          passed: false,
          gateFailed: 'gate5EntityOrLen',
          reason: `引入当前时间窗未出现的角色/实体"${epEnt}"`,
        };
      }
    }
  }

  // Gate 1: Similarity & anti-synonym-swap check against every source text
  // Mask shared allowed proper nouns (>= 2 chars) to a single marker so keeping e.g. "罗小黑" in a short rewrite doesn't falsely trip similarity
  const allowedListSorted = Array.from(allowedSet)
    .filter((e) => e.length >= 2)
    .sort((a, b) => b.length - a.length);
  const maskSharedEntities = (s: string, other: string): [string, string] => {
    let a = s;
    let b = other;
    for (const ent of allowedListSorted) {
      if (a.includes(ent) && b.includes(ent)) {
        const re = new RegExp(escapeRegExp(ent), 'g');
        a = a.replace(re, '◇');
        b = b.replace(re, '◇');
      }
    }
    return [a, b];
  };

  for (const src of sourceTexts) {
    const [maskedCand, maskedSrc] = maskSharedEntities(text, src);
    const jac = bigramJaccard(maskedCand, maskedSrc);
    const lcs = longestCommonSubstringRatio(maskedCand, maskedSrc);
    if (jac >= maxJac || lcs >= maxLcs) {
      return {
        passed: false,
        gateFailed: 'gate1Similarity',
        reason: `与原句字面重合过高(Jaccard=${jac.toFixed(2)}≥${maxJac.toFixed(2)}, LCS=${lcs.toFixed(2)})`,
      };
    }
  }

  // Gate 3: Assertion fidelity
  if (card.assertion === 'question') {
    const hasQuestionCue =
      /[？?]|(吗|呢|吧|啥|什么|怎么|为啥|为什么|难道|到底|是谁|哪|猜|真假|真的假的|真的吗)/.test(
        text
      );
    const hasHardAnswer = /(原来是|其实就是|真相是|肯定是|绝对是|实锤)/.test(text);
    if (hasHardAnswer || !hasQuestionCue) {
      return {
        passed: false,
        gateFailed: 'gate3Assertion',
        reason: '原事件为question提问，生成句丢失疑问语气或擅自下定论',
      };
    }
  } else if (card.assertion === 'guess') {
    if (/(绝对是|肯定是|百分百|实锤了|早就知道结局)/.test(text)) {
      return {
        passed: false,
        gateFailed: 'gate3Assertion',
        reason: '原事件为guess猜测，生成句越界给出绝对结论',
      };
    }
  }

  // Gate 2: Semantic drift check (ensure generated text does not contradict dominant emotion)
  const positiveCue = /(好甜|太甜|好幸福|开心|笑死|好嗑|太甜了)/.test(text);
  const negativeCue = /(气死|拳头硬|太坏|好惨|泪目|哭死|刀人|窒息)/.test(text);
  if (
    (card.emotion === '愤怒' || card.emotion === '悲伤') &&
    positiveCue &&
    !negativeCue
  ) {
    return {
      passed: false,
      gateFailed: 'gate2Drift',
      reason: `情绪极性跑偏(原情绪为${card.emotion}，成句偏正向欢乐)`,
    };
  }
  if (
    (card.emotion === '开心' || card.emotion === '喜爱') &&
    /(气死|拳头硬|太坏|恶心|滚出去)/.test(text)
  ) {
    return {
      passed: false,
      gateFailed: 'gate2Drift',
      reason: `情绪极性跑偏(原情绪为${card.emotion}，成句偏愤怒攻击)`,
    };
  }

  return { passed: true };
}

// ============================================================
// JSON Extraction Helper for Diverse Cloud / Local Models
// ============================================================

function extractJsonArray<T>(raw: string): T[] {
  const cleaned = raw
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1));
      if (Array.isArray(parsed)) return parsed as T[];
    } catch {
      // fall through to recovery
    }
  }
  const objStart = cleaned.indexOf('{');
  const objEnd = cleaned.lastIndexOf('}');
  if (objStart !== -1 && objEnd > objStart) {
    try {
      const obj = JSON.parse(cleaned.slice(objStart, objEnd + 1)) as Record<
        string,
        unknown
      >;
      for (const val of Object.values(obj)) {
        if (Array.isArray(val)) return val as T[];
      }
    } catch {
      // fall through to truncated-array recovery
    }
  }
  if (start !== -1) {
    const recovered: T[] = [];
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let itemStart = -1;
    for (let i = start + 1; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        if (depth === 0) itemStart = i;
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0 && itemStart !== -1) {
          try {
            recovered.push(JSON.parse(cleaned.slice(itemStart, i + 1)) as T);
          } catch {
            // skip malformed element
          }
          itemStart = -1;
        }
      }
    }
    if (recovered.length > 0) return recovered;
  }
  return [];
}

function extractJsonObject<T>(raw: string): T | null {
  const cleaned = raw
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

function inferRuleGenre(
  title: string,
  episode: string,
  sampleTexts: string[]
): { genre: CleaningGenre; reason: string } {
  const metaText = `${title} ${episode}`.toLowerCase();
  const body = sampleTexts.slice(0, 60).join(' ');
  if (
    /(国漫|日漫|动漫|番剧|动画|第\d+话|ova|剧场版|bilibili|bahamut|二次元|作画|op|ed|声优|中配|日配)/i.test(
      `${metaText} ${body}`
    )
  ) {
    return { genre: 'anime', reason: '规则识别为动画/番剧题材，采用 18s 快节奏滑窗' };
  }
  if (
    /(古装|皇上|娘娘|王爷|世子|府里|丫鬟|小姐|老爷|夫人|公子|姑娘|太后|朝堂|江湖|修仙|仙侠|宗门|师尊|武侠|宅斗|权谋|大婚|赐婚)/.test(
      `${metaText} ${body}`
    )
  ) {
    return { genre: 'costume', reason: '规则识别为古装/古风题材，采用 24s 滑窗与人物锁' };
  }
  return { genre: 'modern', reason: '规则识别为现代/都市题材，采用 20s 平衡滑窗' };
}

// ============================================================
// Checkpoint Persistence (Resume on Network Failure / Stop)
// ============================================================

interface CleaningCheckpoint {
  signature: string;
  updatedAt: number;
  completedMoments: Record<
    string,
    {
      eventCard?: EventCard;
      generated: CleanedCommentRecord[];
      pitfallReasons: string[];
      rewrittenRounds: number;
    }
  >;
  usage: CleaningUsageStats;
  gateStats: CleaningGateStats;
}

const CHECKPOINT_PREFIX = 'danmubox_clean_ckpt_v3_';

function computeSignature(
  title: string,
  episode: string,
  inputCount: number,
  genre: CleaningGenreSelection,
  model: string,
  firstText: string,
  lastText: string
): string {
  const raw = `${title}|${episode}|${inputCount}|${genre}|${model}|${firstText}|${lastText}`;
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

export function hasCleaningCheckpoint(
  title: string,
  episode: string,
  items: ParsedDanmuItem[],
  genre: CleaningGenreSelection,
  model: string
): boolean {
  if (typeof localStorage === 'undefined' || items.length === 0) return false;
  const sig = computeSignature(
    title,
    episode,
    items.length,
    genre,
    model,
    items[0]?.text || '',
    items[items.length - 1]?.text || ''
  );
  return Boolean(localStorage.getItem(CHECKPOINT_PREFIX + sig));
}

export function clearCleaningCheckpoint(
  title: string,
  episode: string,
  items: ParsedDanmuItem[],
  genre: CleaningGenreSelection,
  model: string
): void {
  if (typeof localStorage === 'undefined' || items.length === 0) return;
  const sig = computeSignature(
    title,
    episode,
    items.length,
    genre,
    model,
    items[0]?.text || '',
    items[items.length - 1]?.text || ''
  );
  try {
    localStorage.removeItem(CHECKPOINT_PREFIX + sig);
  } catch {
    // ignore
  }
}

function loadCheckpoint(sig: string): CleaningCheckpoint | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(CHECKPOINT_PREFIX + sig);
    if (!raw) return null;
    return JSON.parse(raw) as CleaningCheckpoint;
  } catch {
    return null;
  }
}

function saveCheckpoint(ckpt: CleaningCheckpoint): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(CHECKPOINT_PREFIX + ckpt.signature, JSON.stringify(ckpt));
  } catch {
    // ignore quota errors
  }
}

// ============================================================
// Stage 5 IPTV Top-3-Track Collision-Free Timeline Spacing
// ============================================================

/**
 * Spread comment timestamps within their reaction moment so IPTV top-3-track rendering
 * achieves continuous flow with minimal or zero overflow drops.
 */
function scheduleIptvThreeTrackTimestamps(
  records: CleanedCommentRecord[],
  videoDuration: number
): CleanedCommentRecord[] {
  const sorted = [...records].sort((a, b) => a.time - b.time);
  const TRACKS = 3;
  const STAGE_W = 1280;
  const SCROLL_DUR = 9.0;
  const GAP_PX = 42;
  const CHAR_PX = 24;

  // Track next earliest clear entry time for each of the 3 IPTV top tracks
  const trackReadyAt: number[] = new Array(TRACKS).fill(-100);
  const out: CleanedCommentRecord[] = [];

  for (const rec of sorted) {
    const estWidth = Math.max(96, Array.from(rec.text).length * CHAR_PX);
    const speed = (STAGE_W + estWidth) / SCROLL_DUR;
    // Time until tail clears right edge + gap
    const tailClearSec = (estWidth + GAP_PX) / speed;

    // Find track that becomes available earliest
    let bestTrack = 0;
    for (let t = 1; t < TRACKS; t++) {
      if (trackReadyAt[t] < trackReadyAt[bestTrack]) {
        bestTrack = t;
      }
    }

    let scheduledTime = rec.time;
    if (scheduledTime < trackReadyAt[bestTrack]) {
      // Gently nudge forward (capped at +18s so comments remain anchored near their plot moment)
      const nudged = trackReadyAt[bestTrack] + 0.08;
      scheduledTime = nudged - rec.time <= 18 ? nudged : rec.time + 0.25;
    }

    // Clamp to valid video duration
    if (videoDuration > 0 && scheduledTime > videoDuration - 0.5) {
      scheduledTime = Math.max(0, videoDuration - 0.5);
    }

    trackReadyAt[bestTrack] = scheduledTime + Math.max(0.9, tailClearSec);

    out.push({
      ...rec,
      time: Number(scheduledTime.toFixed(3)),
    });
  }

  out.sort((a, b) => a.time - b.time);
  return out;
}

// ============================================================
// Main 5-Stage Pipeline Orchestrator
// ============================================================

export interface CleaningProgressUpdate {
  stage: 0 | 1 | 2 | 3 | 4 | 5;
  stageLabel: string;
  percent: number;
  detail: string;
}

export interface RunCleaningPipelineParams {
  title: string;
  episode: string;
  source?: string;
  animeId?: number;
  episodeId?: number;
  keyword?: string;
  videoDuration?: number;
  items: ParsedDanmuItem[];
  aiConfig: AiModelConfig;
  cleaningConfig: CleaningConfig;
  iptvConfig: IptvExportConfig;
  resumeFromCheckpoint?: boolean;
  signal?: AbortSignal;
  onProgress?: (update: CleaningProgressUpdate) => void;
}

function computeEstimatedCostYuan(
  usage: CleaningUsageStats,
  aiConfig: AiModelConfig
): number {
  const uncachedPrompt = Math.max(0, usage.promptTokens - usage.cachedTokens);
  const inputCost = (uncachedPrompt / 1_000_000) * (aiConfig.inputPricePer1M || 0);
  const cachedCost =
    (usage.cachedTokens / 1_000_000) * (aiConfig.cachedInputPricePer1M || 0);
  const outputCost =
    (usage.completionTokens / 1_000_000) * (aiConfig.outputPricePer1M || 0);
  return Number((inputCost + cachedCost + outputCost).toFixed(4));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runDanmakuCleaningPipeline(
  params: RunCleaningPipelineParams
): Promise<CleaningRunReport> {
  const startedAt = Date.now();
  const {
    title,
    episode,
    source,
    animeId,
    episodeId,
    keyword,
    videoDuration,
    items,
    aiConfig,
    cleaningConfig,
    iptvConfig,
    resumeFromCheckpoint = true,
    signal,
    onProgress,
  } = params;

  const checkAbort = () => {
    if (signal?.aborted) {
      throw new DOMException('用户已手动中止清洗任务', 'AbortError');
    }
  };

  const reportProgress = (
    stage: 0 | 1 | 2 | 3 | 4 | 5,
    stageLabel: string,
    percent: number,
    detail: string
  ) => {
    onProgress?.({ stage, stageLabel, percent, detail });
  };

  const canUseLlm =
    aiConfig.mode !== 'rules-only' &&
    Boolean(aiConfig.baseUrl.trim()) &&
    Boolean(aiConfig.model.trim());

  const usage: CleaningUsageStats = {
    modelName: canUseLlm ? aiConfig.model : '纯规则离线',
    llmRequests: 0,
    embeddingRequests: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    embeddingTokens: 0,
    totalTokens: 0,
    estimatedCostYuan: 0,
    budgetTriggered: false,
    cacheHitRate: 0,
    usedEmbeddingModel: false,
    clusteringMethod: 'rules',
    degradedToRules: !canUseLlm,
  };

  let consecutiveErrors = 0;

  const recordUsage = (u: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
  }) => {
    usage.llmRequests += 1;
    usage.promptTokens += u.promptTokens;
    usage.completionTokens += u.completionTokens;
    usage.cachedTokens += u.cachedTokens;
    usage.totalTokens = usage.promptTokens + usage.completionTokens + usage.embeddingTokens;
    usage.cacheHitRate =
      usage.promptTokens > 0
        ? Number(((usage.cachedTokens / usage.promptTokens) * 100).toFixed(1))
        : 0;
    usage.estimatedCostYuan = computeEstimatedCostYuan(usage, aiConfig);
    if (
      aiConfig.budgetLimitYuan > 0 &&
      usage.estimatedCostYuan >= aiConfig.budgetLimitYuan
    ) {
      usage.budgetTriggered = true;
    }
  };

  const callWithBackoff = async (
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    temperature: number,
    maxTokens = 4096
  ): Promise<ChatCallResult> => {
    let attempt = 0;
    while (true) {
      checkAbort();
      try {
        const res = await callAiChat(aiConfig, messages, {
          temperature,
          maxTokens,
          signal,
        });
        consecutiveErrors = 0;
        recordUsage(res.usage);
        return res;
      } catch (err) {
        if ((err as Error).name === 'AbortError') throw err;
        attempt++;
        const status = (err as Error & { status?: number }).status || 0;
        if (attempt <= 2 && (status === 429 || status >= 500 || status === 0)) {
          await sleep(700 * attempt);
          continue;
        }
        consecutiveErrors++;
        throw err;
      }
    }
  };

  const gateStats: CleaningGateStats = {
    passed: 0,
    gate1Similarity: 0,
    gate2Drift: 0,
    gate3Assertion: 0,
    gate4AiTone: 0,
    gate5EntityOrLen: 0,
    feedbackRewrites: 0,
  };

  // ========================================================
  // Stage 0 / Step 01: Mandatory Pre-Cleaning (Likes + Repeat Counts + Platform Bracket Stickers)
  // ========================================================
  reportProgress(
    0,
    '段 0 · 第一步预清理与归一化',
    6,
    `正在对 ${items.length} 条弹幕执行第一步预清理（去除点赞数、复读计数 xN、平台方括号表情码）…`
  );
  checkAbort();

  const sortedRaw = [...items]
    .filter((it) => Number.isFinite(it.time) && it.time >= 0)
    .sort((a, b) => a.time - b.time);

  const stage0InputCount = sortedRaw.length;
  const inferredDuration =
    videoDuration && videoDuration > 0
      ? videoDuration
      : sortedRaw.length > 0
        ? Math.max(60, Math.ceil(sortedRaw[sortedRaw.length - 1].time + 15))
        : 600;

  interface DedupedUnit {
    time: number;
    text: string;
    norm: string;
    weight: number;
  }

  const complianceAuditLogs: ComplianceAuditEntry[] = [];
  const pushAuditLog = (entry: Omit<ComplianceAuditEntry, 'id'>) => {
    if (complianceAuditLogs.length < 400) {
      complianceAuditLogs.push({
        ...entry,
        id: `aud-${complianceAuditLogs.length + 1}`,
      });
    }
  };

  let s01PreCleanedSymbols = 0;
  let s01LikeStripped = 0;
  let s01RepeatStripped = 0;
  let s01StickerStripped = 0;

  // Step 01 executes FIRST unconditionally on every raw comment
  const step01NormalizedItems: Array<{
    time: number;
    originalText: string;
    cleanedText: string;
    strippedAny: boolean;
  }> = [];

  for (const item of sortedRaw) {
    const pre = preCleanStep1Text(item.text, { stripLikes: true });
    if (pre.modified) {
      s01PreCleanedSymbols++;
      if (pre.strippedLike) s01LikeStripped++;
      if (pre.strippedRepeat) s01RepeatStripped++;
      if (pre.strippedSticker) s01StickerStripped++;

      if (pre.text) {
        const parts: string[] = [];
        if (pre.strippedLike) parts.push('点赞数');
        if (pre.strippedRepeat) parts.push('复读计数');
        if (pre.strippedSticker) parts.push('方括号表情码');
        const cat: ComplianceAuditEntry['category'] = pre.strippedLike
          ? 'like_stripped'
          : pre.strippedRepeat
            ? 'repeat_stripped'
            : 'sticker_stripped';
        pushAuditLog({
          time: item.time,
          stage: 'stage1_like_strip',
          category: cat,
          originalText: item.text,
          cleanedText: pre.text,
          reason: `第一步预清理已剥离：${parts.join(' + ')}`,
        });
      }
    }

    step01NormalizedItems.push({
      time: item.time,
      originalText: item.text,
      cleanedText: pre.text,
      strippedAny: pre.modified,
    });
  }

  // ========================================================
  // Stage 1: Step 02 Rule Noise Filtering + Step 03/04 Exact & Near Dedup
  // ========================================================
  reportProgress(
    1,
    '段 1 · 规则过滤与去重',
    14,
    `第一步已预清理 ${s01PreCleanedSymbols} 条（去赞 ${s01LikeStripped} / 去复读 ${s01RepeatStripped} / 去表情码 ${s01StickerStripped}），正执行合规过滤与去重…`
  );
  checkAbort();

  let stage1NoiseRemoved = 0;
  const s02LikeStripped = s01LikeStripped;
  let s02PlatformRemoved = 0;
  let s02IptvNonCompliantRemoved = 0;
  let s02SpamRemoved = 0;

  const customBlockwords = (cleaningConfig.customBlockwordsText || '')
    .split(/[,，、;\n\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 1);
  const filterPlatformEnabled = cleaningConfig.filterPlatformTerms !== false;
  const filterIptvEnabled = cleaningConfig.filterIptvNonCompliant !== false;

  // Step 02: Filter noise / platform terms / IPTV non-compliant comments on Step 01 clean text
  const passedStep02: Array<{ time: number; text: string; norm: string }> = [];

  for (const item of step01NormalizedItems) {
    const noiseVerdict = classifyStage1Noise(item.cleanedText, item.strippedAny, {
      filterPlatformTerms: filterPlatformEnabled,
      filterIptvNonCompliant: filterIptvEnabled,
      customBlockwords,
    });
    if (noiseVerdict.isNoise) {
      stage1NoiseRemoved++;
      if (noiseVerdict.category === 'platform_term') s02PlatformRemoved++;
      else if (noiseVerdict.category === 'iptv_noncompliant') s02IptvNonCompliantRemoved++;
      else s02SpamRemoved++;
      pushAuditLog({
        time: item.time,
        stage: 'stage1_filter',
        category: noiseVerdict.category,
        originalText: item.originalText,
        reason: noiseVerdict.reason,
      });
      continue;
    }

    const norm = normalizeForComparison(item.cleanedText);
    if (norm.length < 2) {
      stage1NoiseRemoved++;
      s02SpamRemoved++;
      pushAuditLog({
        time: item.time,
        stage: 'stage1_filter',
        category: 'spam_noise',
        originalText: item.originalText,
        reason: '归一化后有效字符不足 2 字',
      });
      continue;
    }

    passedStep02.push({ time: item.time, text: item.cleanedText, norm });
  }

  // Step 03: Exact Dedup (within 4.0s window)
  const exactUnits: DedupedUnit[] = [];
  for (const u of passedStep02) {
    let mergedExact = false;
    for (let i = exactUnits.length - 1; i >= 0; i--) {
      const prev = exactUnits[i];
      if (u.time - prev.time > 4.0) break;
      if (prev.norm === u.norm) {
        prev.weight += 1;
        mergedExact = true;
        break;
      }
    }
    if (!mergedExact) {
      exactUnits.push({ time: u.time, text: u.text, norm: u.norm, weight: 1 });
    }
  }
  const s03AfterExactDedup = exactUnits.length;

  // Step 04: Near Dedup (bigramJaccard >= 0.85 within 2.5s window)
  const cleanUnits: DedupedUnit[] = [];
  for (const u of exactUnits) {
    let mergedNear = false;
    for (let i = cleanUnits.length - 1; i >= 0; i--) {
      const prev = cleanUnits[i];
      if (u.time - prev.time > 2.5) break;
      if (bigramJaccard(u.text, prev.text) >= 0.85) {
        prev.weight += u.weight;
        if (u.text.length > prev.text.length && u.text.length <= 36) {
          prev.text = u.text;
        }
        mergedNear = true;
        break;
      }
    }
    if (!mergedNear) {
      cleanUnits.push({ ...u });
    }
  }

  const stage1DedupedCount = cleanUnits.length;

  // ========================================================
  // Stage 1.5: Two-Phase LLM Proper Noun Library (Show Encyclopedia + High-Freq Candidate Audit)
  // ========================================================
  const cleanUnitTexts = cleanUnits.map((u) => u.text);
  const highFreqCandidates = extractHighFreqNgramCandidates(cleanUnitTexts, 36);
  const ruleEntities = extractLockedEntities(
    cleanUnitTexts,
    cleaningConfig.customEntitiesText,
    title
  );
  const manualGenre: CleaningGenre | null =
    !cleaningConfig.autoDetectStrategy && cleaningConfig.genre !== 'auto'
      ? cleaningConfig.genre
      : null;

  const sampleForStrategy: string[] = [];
  if (cleanUnits.length > 0) {
    const sampleN = Math.min(24, cleanUnits.length);
    const step = cleanUnits.length / sampleN;
    for (let i = 0; i < sampleN; i++) {
      sampleForStrategy.push(cleanUnits[Math.floor(i * step)].text);
    }
  }

  const specifiedTargetPerMinute = Math.max(
    5,
    Math.min(200, Math.round(Number(cleaningConfig.targetPerMinute) || 70))
  );

  const ruleGenreGuess = inferRuleGenre(title, episode, sampleForStrategy);
  let strategyAnalysis: AiStrategyAnalysis = {
    resolvedGenre: manualGenre || ruleGenreGuess.genre,
    genreReason: manualGenre
      ? `手动指定为「${GENRE_PROFILES[manualGenre].label}」`
      : ruleGenreGuess.reason,
    recommendedDensity: specifiedTargetPerMinute,
    windowSec: GENRE_PROFILES[manualGenre || ruleGenreGuess.genre].windowSec,
    aiEntities: [],
    showGlossaryEntities: [],
    rejectedCandidates: [],
    decidedBy: 'rules',
  };

  let showGlossaryEntities: string[] = [];
  let verifiedDanmuEntities: string[] = [];
  let rejectedNonEntities: string[] = [];

  if (canUseLlm && cleanUnits.length > 0 && !usage.budgetTriggered) {
    reportProgress(
      2,
      '段 2 · AI 检索剧集专有名词库并甄别高频词',
      19,
      `正在调用 ${aiConfig.model} 检索《${title}》专有名词库并审核高频候选词…`
    );
    try {
      const stratRes = await callWithBackoff(
        [
          { role: 'system', content: STRATEGY_SYSTEM_PROMPT },
          {
            role: 'user',
            content: JSON.stringify({
              title,
              episode,
              duration_minutes: Number((inferredDuration / 60).toFixed(1)),
              deduped_comments_count: stage1DedupedCount,
              high_freq_candidates: highFreqCandidates.slice(0, 24),
              sampled_comments: sampleForStrategy,
            }),
          },
        ],
        0.15,
        3072
      );

      const parsedStrat = extractJsonObject<{
        genre?: string;
        genre_reason?: string;
        show_encyclopedia_entities?: unknown[];
        verified_danmu_entities?: unknown[];
        rejected_non_entities?: unknown[];
        entities?: unknown[];
        window_sec?: number;
      }>(stratRes.content);

      if (parsedStrat) {
        const aiGenre: CleaningGenre =
          parsedStrat.genre === 'anime' ||
          parsedStrat.genre === 'costume' ||
          parsedStrat.genre === 'modern'
            ? parsedStrat.genre
            : ruleGenreGuess.genre;

        const cleanStrList = (arr: unknown, cap: number): string[] =>
          Array.isArray(arr)
            ? arr
                .map((e) => String(e || '').trim())
                .filter(
                  (e) =>
                    e.length >= 2 &&
                    e.length <= 14 &&
                    !ENTITY_STOPWORDS.has(e) &&
                    !ENTITY_EXTRA_STOP_RE.test(e)
                )
                .slice(0, cap)
            : [];

        showGlossaryEntities = cleanStrList(parsedStrat.show_encyclopedia_entities, 24);
        verifiedDanmuEntities = cleanStrList(
          parsedStrat.verified_danmu_entities ?? parsedStrat.entities,
          16
        );
        rejectedNonEntities = Array.isArray(parsedStrat.rejected_non_entities)
          ? parsedStrat.rejected_non_entities
              .map((e) => String(e || '').trim())
              .filter(Boolean)
              .slice(0, 24)
          : [];

        const mergedAiList = Array.from(
          new Set([...showGlossaryEntities, ...verifiedDanmuEntities])
        );

        const resolvedGenre = manualGenre || aiGenre;
        const aiWindow = Math.max(
          14,
          Math.min(
            28,
            Math.round(Number(parsedStrat.window_sec) || GENRE_PROFILES[resolvedGenre].windowSec)
          )
        );

        strategyAnalysis = {
          resolvedGenre,
          genreReason: manualGenre
            ? `手动指定为「${GENRE_PROFILES[manualGenre].label}」· AI 剧集专名库 ${showGlossaryEntities.length} 词 + 弹幕甄别 ${verifiedDanmuEntities.length} 词`
            : typeof parsedStrat.genre_reason === 'string' && parsedStrat.genre_reason.trim()
              ? parsedStrat.genre_reason.trim().slice(0, 56)
              : `AI 识别为「${GENRE_PROFILES[resolvedGenre].label}」`,
          recommendedDensity: specifiedTargetPerMinute,
          windowSec: aiWindow,
          aiEntities: mergedAiList,
          showGlossaryEntities,
          rejectedCandidates: rejectedNonEntities,
          decidedBy: 'llm',
        };
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
    }
  }

  const genreProfile = GENRE_PROFILES[strategyAnalysis.resolvedGenre] || GENRE_PROFILES.costume;
  const manualWinSec =
    cleaningConfig.windowSecOverride && cleaningConfig.windowSecOverride >= 8
      ? Math.max(8, Math.min(45, Math.round(cleaningConfig.windowSecOverride)))
      : 0;
  const winSec = manualWinSec || strategyAnalysis.windowSec || genreProfile.windowSec;
  if (manualWinSec > 0) {
    strategyAnalysis = { ...strategyAnalysis, windowSec: manualWinSec };
  }
  const effectiveTargetPerMinute = specifiedTargetPerMinute;

  // Build authoritative proper-noun whitelist (NEVER mix raw rule n-grams back in when LLM succeeded!)
  const userCustomEntities = (cleaningConfig.customEntitiesText || '')
    .split(/[,，、;\n\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 14);

  const entitySourceMap = new Map<string, 'custom' | 'show' | 'ai' | 'rule'>();
  for (const e of userCustomEntities) {
    if (!entitySourceMap.has(e)) entitySourceMap.set(e, 'custom');
  }
  for (const e of showGlossaryEntities) {
    if (!entitySourceMap.has(e)) entitySourceMap.set(e, 'show');
  }
  for (const e of verifiedDanmuEntities) {
    if (!entitySourceMap.has(e)) entitySourceMap.set(e, 'ai');
  }
  if (strategyAnalysis.decidedBy !== 'llm') {
    for (const e of ruleEntities) {
      if (!entitySourceMap.has(e)) entitySourceMap.set(e, 'rule');
    }
  }

  const usedLlmEntities =
    strategyAnalysis.decidedBy === 'llm' &&
    (showGlossaryEntities.length > 0 || verifiedDanmuEntities.length > 0);

  const lockedEntities = usedLlmEntities
    ? sanitizeProperNounWhitelist(
        [...showGlossaryEntities, ...verifiedDanmuEntities],
        cleanUnitTexts,
        userCustomEntities,
        title,
        {
          protectedEntities: showGlossaryEntities,
          rejectedEntities: rejectedNonEntities,
          requireAppearance: false,
        }
      )
    : sanitizeProperNounWhitelist(
        ruleEntities,
        cleanUnitTexts,
        userCustomEntities,
        title,
        { rejectedEntities: rejectedNonEntities }
      );

  const customSetForStats = new Set(userCustomEntities);
  const entityStats: CleaningEntityStat[] = lockedEntities
    .map((name) => {
      let count = 0;
      for (const u of cleanUnits) {
        if (u.text.includes(name)) count += u.weight;
      }
      return {
        name,
        count,
        source: entitySourceMap.get(name) || (usedLlmEntities ? 'show' : 'rule'),
      };
    })
    .filter((ent) => ent.count > 0 || customSetForStats.has(ent.name))
    .sort((a, b) => b.count - a.count);

  // ========================================================
  // Stage 2: Sliding Time-Window Clustering
  //   Priority 1: Embedding model (if enabled & available)
  //   Priority 2: LLM semantic clustering (auto-used when no embedding model!)
  //   Priority 3: Local lexical + entity rules
  // ========================================================
  reportProgress(
    2,
    '段 2 · 滑窗聚类与实体锁定',
    26,
    `按「${genreProfile.label}」${winSec}s 滑动时间窗聚合反应瞬间（已锁定 ${lockedEntities.length} 个实体）…`
  );
  checkAbort();

  let unitEmbeddings: number[][] | null = null;
  if (
    canUseLlm &&
    aiConfig.useEmbedding &&
    aiConfig.embeddingBaseUrl &&
    aiConfig.embeddingModel &&
    cleanUnits.length > 0 &&
    cleanUnits.length <= 2400
  ) {
    try {
      const vectors: number[][] = [];
      const chunkSize = 48;
      for (let i = 0; i < cleanUnits.length; i += chunkSize) {
        checkAbort();
        const slice = cleanUnits.slice(i, i + chunkSize).map((u) => u.text);
        const embRes = await callAiEmbeddings(aiConfig, slice, signal);
        usage.embeddingRequests += 1;
        usage.embeddingTokens += embRes.tokens;
        usage.totalTokens = usage.promptTokens + usage.completionTokens + usage.embeddingTokens;
        vectors.push(...embRes.embeddings);
        reportProgress(
          2,
          '段 2 · 向量语义聚类',
          26 + Math.round(((i + slice.length) / cleanUnits.length) * 14),
          `已完成 ${Math.min(i + slice.length, cleanUnits.length)} / ${cleanUnits.length} 条向量编码…`
        );
      }
      if (vectors.length === cleanUnits.length) {
        unitEmbeddings = vectors;
        usage.usedEmbeddingModel = true;
        usage.clusteringMethod = 'embedding';
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      unitEmbeddings = null;
      usage.usedEmbeddingModel = false;
    }
  }

  interface RawCluster {
    id: string;
    minTime: number;
    maxTime: number;
    timeWeightedSum: number;
    rawCount: number;
    units: DedupedUnit[];
    centroidEmbedding?: number[];
    entities: Set<string>;
  }

  let clusters: RawCluster[] = [];
  const simThresh = unitEmbeddings ? 0.66 : genreProfile.simThreshold;

  for (let idx = 0; idx < cleanUnits.length; idx++) {
    const unit = cleanUnits[idx];
    const unitEnts = lockedEntities.filter((e) => unit.text.includes(e));
    const vec = unitEmbeddings ? unitEmbeddings[idx] : undefined;

    let bestCluster: RawCluster | null = null;
    let bestScore = -1;

    for (let c = clusters.length - 1; c >= 0; c--) {
      const cl = clusters[c];
      if (unit.time - cl.maxTime > winSec) break;
      if (unit.time - cl.minTime > winSec * 1.45) continue;

      let sim = 0;
      if (vec && cl.centroidEmbedding) {
        sim = cosineSimilarity(vec, cl.centroidEmbedding);
      } else {
        let maxLex = 0;
        const sampleLimit = Math.min(4, cl.units.length);
        for (let s = 0; s < sampleLimit; s++) {
          const lex = bigramJaccard(unit.text, cl.units[s].text);
          if (lex > maxLex) maxLex = lex;
        }
        const sharedEntity = unitEnts.some((e) => cl.entities.has(e));
        const closeInTime = unit.time - cl.maxTime <= winSec * 0.35;
        sim = maxLex + (sharedEntity ? 0.32 : 0) + (sharedEntity && closeInTime ? 0.14 : 0);
      }

      if (sim >= simThresh && sim > bestScore) {
        bestScore = sim;
        bestCluster = cl;
      }
    }

    if (bestCluster) {
      bestCluster.units.push(unit);
      bestCluster.maxTime = Math.max(bestCluster.maxTime, unit.time);
      bestCluster.rawCount += unit.weight;
      bestCluster.timeWeightedSum += unit.time * unit.weight;
      for (const e of unitEnts) bestCluster.entities.add(e);
    } else {
      clusters.push({
        id: `M${String(clusters.length + 1).padStart(4, '0')}`,
        minTime: unit.time,
        maxTime: unit.time,
        timeWeightedSum: unit.time * unit.weight,
        rawCount: unit.weight,
        units: [unit],
        centroidEmbedding: vec,
        entities: new Set(unitEnts),
      });
    }
  }

  const s08TimeMoments = clusters.length;
  let s07SemanticGroups = clusters.length;

  // Stage 2b: Automatic LLM Semantic Window Clustering when NO Embedding model is available!
  if (!unitEmbeddings && canUseLlm && !usage.budgetTriggered && clusters.length >= 6) {
    // Group adjacent micro-clusters into dense semantic blocks (span <= winSec * 1.6, 4..16 items)
    interface SemBlock {
      blockId: string;
      items: RawCluster[];
    }
    const semBlocks: SemBlock[] = [];
    let currentItems: RawCluster[] = [];
    for (const cl of clusters) {
      if (currentItems.length === 0) {
        currentItems.push(cl);
        continue;
      }
      const firstT = currentItems[0].minTime;
      if (cl.minTime - firstT <= winSec * 1.5 && currentItems.length < 14) {
        currentItems.push(cl);
      } else {
        if (currentItems.length >= 4) {
          semBlocks.push({
            blockId: `B${semBlocks.length + 1}`,
            items: currentItems,
          });
        }
        currentItems = [cl];
      }
    }
    if (currentItems.length >= 4) {
      semBlocks.push({
        blockId: `B${semBlocks.length + 1}`,
        items: currentItems,
      });
    }

    // Prioritize top 4 highest-density blocks into 1 concise LLM call so Stage 2 stays fast even on reasoning models
    const selectedBlocks = [...semBlocks]
      .sort((a, b) => b.items.length - a.items.length)
      .slice(0, 4)
      .map((b) => ({ ...b, items: b.items.slice(0, 10) }));

    if (selectedBlocks.length > 0) {
      usage.clusteringMethod = 'llm';
      const clusterById = new Map(clusters.map((c) => [c.id, c]));
      const absorbedIds = new Set<string>();

      reportProgress(
        2,
        '段 2 · LLM 语义聚类（无向量模型自动启用）',
        32,
        `未配置向量模型，正由 ${aiConfig.model} 进行窗口内高密微簇语义聚类…`
      );

      const blockPayload = selectedBlocks.map((b) => ({
        block_id: b.blockId,
        clusters: b.items.map((cl) => ({
          id: cl.id,
          time: formatSeconds(cl.minTime),
          text: cl.units[0]?.text.slice(0, 26) || '',
        })),
      }));

      try {
        const mergeRes = await callWithBackoff(
          [
            { role: 'system', content: LLM_CLUSTER_SYSTEM_PROMPT },
            {
              role: 'user',
              content: `作品：《${title}》 ${episode}（${genreProfile.label}）\n请对以下时间窗微簇做语义合并：\n${JSON.stringify(blockPayload)}`,
            },
          ],
          0.15,
          3072
        );

        const parsedMerges = extractJsonArray<{
          block_id?: string;
          merge_groups?: unknown[];
        }>(mergeRes.content);

        for (const entry of parsedMerges) {
          if (!Array.isArray(entry.merge_groups)) continue;
          for (const grp of entry.merge_groups) {
            if (!Array.isArray(grp) || grp.length < 2) continue;
            const validIds = grp
              .map((id) => String(id || '').trim())
              .filter((id) => clusterById.has(id) && !absorbedIds.has(id));
            if (validIds.length < 2) continue;
            const target = clusterById.get(validIds[0])!;
            for (let k = 1; k < validIds.length; k++) {
              const donor = clusterById.get(validIds[k])!;
              if (Math.abs(donor.minTime - target.minTime) > winSec * 2.2) continue;
              target.units.push(...donor.units);
              target.minTime = Math.min(target.minTime, donor.minTime);
              target.maxTime = Math.max(target.maxTime, donor.maxTime);
              target.rawCount += donor.rawCount;
              target.timeWeightedSum += donor.timeWeightedSum;
              for (const e of donor.entities) target.entities.add(e);
              absorbedIds.add(donor.id);
            }
          }
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError') throw err;
      }

      if (absorbedIds.size > 0) {
        clusters = clusters
          .filter((cl) => !absorbedIds.has(cl.id))
          .map((cl, idx) => ({
            ...cl,
            id: `M${String(idx + 1).padStart(4, '0')}`,
          }));
      }
      s07SemanticGroups = clusters.length;
    }
  }
  const s09MergedEvents = clusters.length;

  // ========================================================
  // Stage 3: Event Priority Tiering (A / B / C) & Quota Planning
  // ========================================================
  reportProgress(
    3,
    '段 3 · 事件优先级分级与配额规划',
    44,
    canUseLlm
      ? `已聚出 ${clusters.length} 个观影事件，正在按热度与时间轴覆盖规划全量 AI 原创改写…`
      : `已聚出 ${clusters.length} 个观影事件，按热度与信息密度分级…`
  );
  checkAbort();

  const episodeMinutes = Math.max(1, inferredDuration / 60);
  const densityCap = Math.max(
    40,
    Math.round(episodeMinutes * Math.max(5, effectiveTargetPerMinute || 70))
  );

  const moments: ReactionMoment[] = clusters.map((cl) => {
    const centerTime = cl.rawCount > 0 ? cl.timeWeightedSum / cl.rawCount : cl.minTime;
    const rankedUnits = [...cl.units].sort(
      (a, b) => b.weight - a.weight || b.text.length - a.text.length
    );
    const sampleTexts = rankedUnits.slice(0, 6).map((u) => u.text);
    const representativeText = sampleTexts[0] || '';
    const ents = Array.from(cl.entities);

    const hasQuestionOrTwist = /[？?]|(为什么|为啥|反转|居然|竟然|卧槽|伏笔|真相|秘密)/.test(
      sampleTexts.join(' ')
    );
    const hasRichInfo =
      representativeText.length >= 11 && (ents.length > 0 || hasQuestionOrTwist);

    let tier: 'A' | 'B' | 'C' = 'C';
    let tierReason = canUseLlm
      ? '轻反应瞬间 → C 级 AI 精准原创改写'
      : '低频孤立弹幕 → C 级离线模板/裁剪';

    if (cl.rawCount >= 4 || (cl.rawCount >= 2 && (ents.length > 0 || hasQuestionOrTwist))) {
      tier = 'A';
      tierReason =
        cl.rawCount >= 4
          ? `高热聚簇(${cl.rawCount}条) → A 级 AI 原创改写`
          : `实体/强剧情簇(${cl.rawCount}条) → A 级 AI 原创改写`;
    } else if (hasRichInfo) {
      tier = 'A';
      tierReason = '高信息量剧情/人物点评 → A 级 AI 原创改写';
    } else if (
      cl.rawCount >= 2 ||
      /(哈哈|笑死|好美|好帅|泪目|心疼|气死|绝了|好听|演技|画面|紧张|高能|期待|可爱|萌)/.test(
        representativeText
      )
    ) {
      tier = 'B';
      tierReason = canUseLlm
        ? '中等共鸣/情绪瞬间 → B 级 AI 原创改写'
        : '中等共鸣/情绪表达 → B 级离线模板装配';
    }

    return {
      id: cl.id,
      centerTime: Number(centerTime.toFixed(2)),
      minTime: Number(cl.minTime.toFixed(2)),
      maxTime: Number(cl.maxTime.toFixed(2)),
      rawCount: cl.rawCount,
      tier,
      tierReason,
      representativeText,
      sampleTexts,
      lockedEntities: ents,
      pitfallReasons: [],
      rewrittenRounds: 0,
      generated: [],
    };
  });

  const tierAMoments = moments.filter((m) => m.tier === 'A');
  const tierBCount = moments.filter((m) => m.tier === 'B').length;
  const tierCCount = moments.filter((m) => m.tier === 'C').length;

  // ========================================================
  // Stage 4: Full-AI Unified Event Induction & Original Creation (ZERO off-topic template padding!)
  // ========================================================
  const usedGlobalTemplates = new Set<string>();

  const sig = computeSignature(
    title,
    episode,
    stage0InputCount,
    cleaningConfig.genre,
    canUseLlm ? aiConfig.model : 'rules-only',
    sortedRaw[0]?.text || '',
    sortedRaw[sortedRaw.length - 1]?.text || ''
  );

  const checkpoint: CleaningCheckpoint =
    resumeFromCheckpoint && canUseLlm
      ? loadCheckpoint(sig) || {
          signature: sig,
          updatedAt: Date.now(),
          completedMoments: {},
          usage: { ...usage },
          gateStats: { ...gateStats },
        }
      : {
          signature: sig,
          updatedAt: Date.now(),
          completedMoments: {},
          usage: { ...usage },
          gateStats: { ...gateStats },
        };

  if (Object.keys(checkpoint.completedMoments).length > 0 && canUseLlm) {
    Object.assign(usage, checkpoint.usage);
    Object.assign(gateStats, checkpoint.gateStats);
  }

  let s11AiRawGenerated = 0;
  let s13ReplenishedGroups = 0;
  let s13ReplenishedCount = 0;

  if (!canUseLlm) {
    usage.degradedToRules = true;
    reportProgress(
      4,
      '段 4 · 离线规则与模板池模式',
      74,
      `纯规则离线模式处理 ${moments.length} 个观影事件（零 API 消耗）…`
    );
    const offlineWeightSum = moments.reduce(
      (acc, m) => acc + Math.sqrt(Math.max(1, m.rawCount)) + (m.tier === 'A' ? 1.2 : m.tier === 'B' ? 0.5 : 0),
      0
    );
    const offlineTargetMap = new Map<string, number>();
    const offlineMaxPerMoment = Math.max(8, Math.ceil((densityCap / Math.max(1, moments.length)) * 2.2));
    for (const m of moments) {
      const w = Math.sqrt(Math.max(1, m.rawCount)) + (m.tier === 'A' ? 1.2 : m.tier === 'B' ? 0.5 : 0);
      const rawQ = offlineWeightSum > 0 ? Math.round((w / offlineWeightSum) * densityCap) : 2;
      offlineTargetMap.set(m.id, Math.max(1, Math.min(offlineMaxPerMoment, rawQ)));
    }
    let offlineSum = Array.from(offlineTargetMap.values()).reduce((a, b) => a + b, 0);
    if (offlineSum < densityCap && moments.length > 0) {
      const ranked = [...moments].sort((a, b) => b.rawCount - a.rawCount);
      let cursor = 0;
      let guard = 0;
      while (offlineSum < densityCap && guard < densityCap * 2) {
        const m = ranked[cursor % ranked.length];
        const cur = offlineTargetMap.get(m.id) || 1;
        if (cur < offlineMaxPerMoment) {
          offlineTargetMap.set(m.id, cur + 1);
          offlineSum += 1;
        }
        cursor++;
        guard++;
      }
    }
    for (let i = 0; i < moments.length; i++) {
      const m = moments[i];
      const card = inferRuleEventCard(m.sampleTexts, m.lockedEntities);
      m.eventCard = card;
      const desired = offlineTargetMap.get(m.id) || 1;
      if (desired > 0) {
        const texts = renderTemplatesForMoment(card, desired, i * 11 + 3, usedGlobalTemplates);
        m.generated = texts.map((text, idx) => ({
          id: `${m.id}-tpl-${idx}`,
          time: Number((m.minTime + idx * 0.9).toFixed(2)),
          text,
          source: 'template',
          momentId: m.id,
          eventSummary: card.event,
          assertion: card.assertion,
          emotion: card.emotion,
        }));
      }
    }
  } else {
    // ---- Full-AI Mode: Select high-signal, timeline-balanced events & guarantee planned quota >= 1.28x densityCap ----
    const targetCountMap = new Map<string, number>();
    const selectedForAi: ReactionMoment[] = [];
    const selectedIdSet = new Set<string>();
    // Overshoot plan budget by +28% to absorb ~20-25% 5-gate quality attrition; Stage 5 trims cleanly to exact densityCap
    const planBudget = Math.ceil(densityCap * 1.28);

    const maxAiEvents = Math.min(
      moments.length,
      Math.max(24, Math.min(240, Math.ceil(densityCap / 5.2)))
    );

    const scoreMoment = (m: ReactionMoment): number => {
      const tierBonus = m.tier === 'A' ? 6 : m.tier === 'B' ? 2.5 : 0;
      const entBonus = Math.min(3, m.lockedEntities.length) * 1.5;
      const lenBonus = m.representativeText.length >= 6 && m.representativeText.length <= 28 ? 1.2 : 0;
      return m.rawCount * 2.2 + tierBonus + entBonus + lenBonus;
    };

    // Pass 1: Guarantee full timeline coverage across ~10-15s buckets
    const bucketSec = Math.max(8, Math.min(15, Math.round(inferredDuration / Math.max(18, maxAiEvents * 0.55))));
    const byBucket = new Map<number, ReactionMoment[]>();
    for (const m of moments) {
      const b = Math.floor(m.centerTime / bucketSec);
      const list = byBucket.get(b) || [];
      list.push(m);
      byBucket.set(b, list);
    }
    for (const [, list] of byBucket) {
      list.sort((a, b) => scoreMoment(b) - scoreMoment(a));
      const pick = list[0];
      if (pick && !selectedIdSet.has(pick.id) && selectedForAi.length < maxAiEvents) {
        selectedForAi.push(pick);
        selectedIdSet.add(pick.id);
      }
    }

    // Pass 2: Fill remaining slots by signal score
    const remainingRanked = moments
      .filter((m) => !selectedIdSet.has(m.id))
      .sort((a, b) => scoreMoment(b) - scoreMoment(a));
    for (const m of remainingRanked) {
      if (selectedForAi.length >= maxAiEvents) break;
      selectedForAi.push(m);
      selectedIdSet.add(m.id);
    }

    selectedForAi.sort((a, b) => a.centerTime - b.centerTime);

    // Dynamic per-event quota caps that scale cleanly for 5-min, 24-min, and 45-min episodes at high density (e.g. 70+/min)
    const avgNeededPerEvent = selectedForAi.length > 0 ? planBudget / selectedForAi.length : 4;
    const dynMaxA = Math.max(10, Math.min(20, Math.ceil(avgNeededPerEvent * 1.85)));
    const dynMaxB = Math.max(7, Math.min(16, Math.ceil(avgNeededPerEvent * 1.45)));
    const dynMaxC = Math.max(5, Math.min(12, Math.ceil(avgNeededPerEvent * 1.15)));

    const getMaxQ = (m: ReactionMoment) =>
      m.tier === 'A' ? dynMaxA : m.tier === 'B' ? dynMaxB : dynMaxC;

    const weightSum = selectedForAi.reduce(
      (acc, m) => acc + Math.sqrt(Math.max(1, m.rawCount)) + (m.tier === 'A' ? 1.2 : m.tier === 'B' ? 0.5 : 0),
      0
    );
    let plannedSum = 0;
    for (const m of selectedForAi) {
      const w = Math.sqrt(Math.max(1, m.rawCount)) + (m.tier === 'A' ? 1.2 : m.tier === 'B' ? 0.5 : 0);
      const rawQuota = weightSum > 0 ? Math.round((w / weightSum) * planBudget) : 3;
      const minQ = m.tier === 'A' ? 3 : 2;
      const q = Math.max(minQ, Math.min(getMaxQ(m), rawQuota));
      targetCountMap.set(m.id, q);
      plannedSum += q;
    }

    // Exact budget conservation: if clamping reduced plannedSum below planBudget, top up highest-signal moments
    if (plannedSum < planBudget && selectedForAi.length > 0) {
      const topUpOrder = [...selectedForAi].sort((a, b) => scoreMoment(b) - scoreMoment(a));
      let progressed = true;
      while (plannedSum < planBudget && progressed) {
        progressed = false;
        for (const m of topUpOrder) {
          if (plannedSum >= planBudget) break;
          const cur = targetCountMap.get(m.id) || 2;
          if (cur < getMaxQ(m)) {
            targetCountMap.set(m.id, cur + 1);
            plannedSum += 1;
            progressed = true;
          }
        }
      }
    }

    for (const m of moments) {
      if (!selectedIdSet.has(m.id)) {
        m.tierReason = '超出目标密度配额 → 已裁减（聚焦高信息量事件）';
      }
    }

    const pendingAiMoments: ReactionMoment[] = [];
    for (const m of selectedForAi) {
      const cached = checkpoint.completedMoments[m.id];
      if (cached) {
        m.eventCard = cached.eventCard;
        m.generated = cached.generated;
        m.pitfallReasons = cached.pitfallReasons;
        m.rewrittenRounds = cached.rewrittenRounds;
      } else {
        pendingAiMoments.push(m);
      }
    }

    const styleDirective = cleaningConfig.customStylePrompt?.trim()
      ? `\n额外风格要求：${cleaningConfig.customStylePrompt.trim()}`
      : '';
    const maxLenLimit = Math.max(12, Math.min(60, cleaningConfig.maxTextLength || 26));
    const showGlossaryHint =
      lockedEntities.length > 0
        ? `本剧已确认专有名词库：${lockedEntities.slice(0, 24).join('、')}`
        : '';

    const runAuditIntoMoment = (
      m: ReactionMoment,
      candidates: string[],
      roundLabel: string,
      maxKeep: number
    ) => {
      const card = m.eventCard!;
      const existingNorms = new Set(
        m.generated.map((g) => normalizeForComparison(g.text))
      );

      for (const cand of candidates) {
        if (m.generated.length >= maxKeep) break;
        s11AiRawGenerated += 1;
        const clean = stripLikeCountAndNoise(cand);
        const norm = normalizeForComparison(clean);
        if (!norm || existingNorms.has(norm)) continue;

        const verdict = auditCandidateComment(
          clean,
          m.sampleTexts,
          card,
          m.lockedEntities,
          lockedEntities,
          {
            maxJaccard: cleaningConfig.similarityMaxJaccard || 0.42,
            maxLength: maxLenLimit,
            filterPlatformTerms: filterPlatformEnabled,
            filterIptvNonCompliant: filterIptvEnabled,
            customBlockwords,
          }
        );
        if (verdict.passed) {
          gateStats.passed += 1;
          existingNorms.add(norm);
          m.generated.push({
            id: `${m.id}-ai-${roundLabel}-${m.generated.length}`,
            time: Number((m.minTime + m.generated.length * 0.85).toFixed(2)),
            text: clean,
            source: 'ai',
            momentId: m.id,
            eventSummary: card.event,
            assertion: card.assertion,
            emotion: card.emotion,
          });
        } else if (verdict.gateFailed) {
          gateStats[verdict.gateFailed] += 1;
          if (verdict.reason && m.pitfallReasons.length < 6) {
            m.pitfallReasons.push(verdict.reason);
          }
          pushAuditLog({
            time: m.centerTime,
            stage: 'stage4_gate',
            category: verdict.gateFailed,
            originalText: cand,
            reason: verdict.reason || '未通过机器检查闸门',
            momentId: m.id,
          });
        }
      }
    };

    if (pendingAiMoments.length > 0) {
      const batchSize = Math.max(4, Math.min(8, cleaningConfig.batchSize || 6));
      const batches: ReactionMoment[][] = [];
      for (let i = 0; i < pendingAiMoments.length; i += batchSize) {
        batches.push(pendingAiMoments.slice(i, i + batchSize));
      }

      let completedBatches = 0;
      const workerCount = Math.max(1, Math.min(3, cleaningConfig.concurrency || 3, batches.length));
      let nextBatchCursor = 0;

      const processSingleBatch = async (bIdx: number) => {
        checkAbort();
        const batch = batches[bIdx];
        const pct = 46 + Math.round((completedBatches / batches.length) * 44);

        if (usage.budgetTriggered || consecutiveErrors >= 3) {
          usage.degradedToRules = true;
          reportProgress(
            4,
            '段 4 · 触发预算/容错降级',
            pct,
            usage.budgetTriggered
              ? `已达单集预算上限 ¥${aiConfig.budgetLimitYuan}，剩余瞬间切换至离线保底…`
              : '模型接口连续异常，已自动降级保底确保成片输出…'
          );
          for (let k = 0; k < batch.length; k++) {
            const m = batch[k];
            const card = inferRuleEventCard(m.sampleTexts, m.lockedEntities);
            m.eventCard = card;
            const desired = Math.min(3, targetCountMap.get(m.id) || 1);
            const texts = renderTemplatesForMoment(
              card,
              desired,
              bIdx * 17 + k,
              usedGlobalTemplates
            );
            m.generated = texts.map((text, idx) => ({
              id: `${m.id}-tpl-${idx}`,
              time: Number((m.minTime + idx * 0.9).toFixed(2)),
              text,
              source: 'template',
              momentId: m.id,
              eventSummary: card.event,
              assertion: card.assertion,
              emotion: card.emotion,
            }));
          }
          completedBatches++;
          return;
        }

        // ---- 4.1 + 4.2 Unified Event Induction + Original Creation (Single Cohesive LLM Call) ----
        reportProgress(
          4,
          '段 4 · 全量 AI 事件归纳与原创改写',
          pct,
          `正在处理第 ${completedBatches + 1}/${batches.length} 批（共 ${pendingAiMoments.length} 个精选事件）· 累计 ${usage.totalTokens.toLocaleString()} Tokens / ¥${usage.estimatedCostYuan.toFixed(3)}`
        );

        const unifiedInput = JSON.stringify(
          batch.map((m) => {
            const want = targetCountMap.get(m.id) || 3;
            return {
              id: m.id,
              time: formatSeconds(m.centerTime),
              count_needed: Math.min(20, Math.ceil(want * 1.35) + 2),
              allowed_entities: m.lockedEntities,
              raw_comments: m.sampleTexts.slice(0, 5),
            };
          })
        );

        const cardMap = new Map<string, EventCard>();
        const generatedRawMap = new Map<string, string[]>();

        try {
          const unifiedRes = await callWithBackoff(
            [
              { role: 'system', content: INTENT_AND_CREATE_SYSTEM_PROMPT },
              {
                role: 'user',
                content: `作品：《${title}》 ${episode}（题材：${genreProfile.label}，单条上限 ${maxLenLimit} 字）\n${showGlossaryHint}${styleDirective}\n请为以下每组弹幕先归纳具体事件卡，再紧扣该事件与原弹幕讨论焦点原创生成 count_needed 条弹幕（彻底换表达，严禁万能套话）：\n${unifiedInput}`,
              },
            ],
            aiConfig.temperature,
            6144
          );

          const parsedRows = extractJsonArray<
            Partial<EventCard> & { id?: string; comments?: unknown[] }
          >(unifiedRes.content);

          for (const row of parsedRows) {
            if (!row.id) continue;
            const m = batch.find((item) => item.id === row.id);
            if (!m) continue;
            const fallback = inferRuleEventCard(m.sampleTexts, m.lockedEntities);
            const emotion = VALID_EMOTIONS.includes(row.emotion as EventEmotion)
              ? (row.emotion as EventEmotion)
              : fallback.emotion;
            const target = VALID_TARGETS.includes(row.target as EventTarget)
              ? (row.target as EventTarget)
              : fallback.target;
            const assertion = VALID_ASSERTIONS.includes(row.assertion as EventAssertion)
              ? (row.assertion as EventAssertion)
              : fallback.assertion;
            const strength = Math.max(
              1,
              Math.min(5, Math.round(Number(row.emotion_strength) || fallback.emotion_strength))
            );
            const namedEntities = Array.isArray(row.named_entities)
              ? row.named_entities
                  .map((s) => String(s).trim())
                  .filter(
                    (s) =>
                      s.length >= 2 &&
                      !ENTITY_STOPWORDS.has(s) &&
                      !ENTITY_EXTRA_STOP_RE.test(s) &&
                      m.sampleTexts.some((raw) => raw.includes(s))
                  )
              : m.lockedEntities;

            cardMap.set(m.id, {
              event:
                typeof row.event === 'string' && row.event.trim().length >= 4
                  ? row.event.trim().slice(0, 28)
                  : fallback.event,
              emotion,
              emotion_strength: strength,
              target,
              assertion,
              named_entities:
                namedEntities.length > 0 ? namedEntities : m.lockedEntities,
            });

            if (Array.isArray(row.comments)) {
              generatedRawMap.set(
                m.id,
                row.comments.map((c) => String(c || '').trim()).filter(Boolean)
              );
            }
          }
        } catch (err) {
          if ((err as Error).name === 'AbortError') throw err;
        }

        for (const m of batch) {
          if (!cardMap.has(m.id)) {
            cardMap.set(m.id, inferRuleEventCard(m.sampleTexts, m.lockedEntities));
          }
          m.eventCard = cardMap.get(m.id)!;
        }

        // ---- 4.3 Five-Gate Machine Audit (keep valid surplus up to 1.3x want to cover gate attrition) ----
        const needFeedbackRewrite: ReactionMoment[] = [];

        for (const m of batch) {
          const want = targetCountMap.get(m.id) || 2;
          const maxKeep = Math.ceil(want * 1.3) + 1;
          const cands = generatedRawMap.get(m.id) || [];
          runAuditIntoMoment(m, cands, 'r1', maxKeep);
          const minNeeded = Math.max(2, Math.ceil(want * 0.78));
          if (
            cleaningConfig.enableFeedbackRewrite &&
            m.generated.length < minNeeded &&
            !usage.budgetTriggered
          ) {
            needFeedbackRewrite.push(m);
          }
        }

        // ---- 4.3b AI-Only Feedback Rewrite & Replenishment (Step 13 — ZERO template padding!) ----
        if (needFeedbackRewrite.length > 0 && !usage.budgetTriggered) {
          reportProgress(
            4,
            '段 4.3 · AI 带着避坑清单重写补足',
            Math.min(92, pct + Math.round(24 / batches.length)),
            `第 ${completedBatches + 1} 批有 ${needFeedbackRewrite.length} 个事件存活不足，启动 AI 避坑重写补足…`
          );

          const rewritePayload = JSON.stringify(
            needFeedbackRewrite.map((m) => {
              const want = targetCountMap.get(m.id) || 2;
              return {
                id: m.id,
                count_needed: Math.max(2, want - m.generated.length + 2),
                event_card: m.eventCard,
                allowed_entities: Array.from(
                  new Set([...m.lockedEntities, ...(m.eventCard?.named_entities || [])])
                ),
                reference_only_do_not_copy: m.sampleTexts.slice(0, 3),
                pitfalls_to_avoid:
                  m.pitfallReasons.length > 0
                    ? m.pitfallReasons
                    : ['避免照抄原句', '紧扣事件卡与参考内容', '保持自然口语短句'],
              };
            })
          );

          try {
            const rwRes = await callWithBackoff(
              [
                { role: 'system', content: CREATION_SYSTEM_PROMPT },
                {
                  role: 'user',
                  content: `作品：《${title}》 ${episode}\n以下弹幕组在上一轮机审中存活不足，请务必避开 pitfalls_to_avoid 中的全部问题，紧扣事件卡与参考原弹幕焦点重新原创生成（严禁万能空话）：\n${rewritePayload}`,
                },
              ],
              Math.min(0.92, (aiConfig.temperature || 0.75) + 0.08),
              4096
            );

            const parsedRw = extractJsonArray<{
              id?: string;
              comments?: unknown[];
            }>(rwRes.content);

            for (const m of needFeedbackRewrite) {
              m.rewrittenRounds += 1;
              gateStats.feedbackRewrites += 1;
              const beforeLen = m.generated.length;
              const want = targetCountMap.get(m.id) || 2;
              const entry = parsedRw.find((e) => e.id === m.id);
              if (entry && Array.isArray(entry.comments)) {
                runAuditIntoMoment(
                  m,
                  entry.comments.map((c) => String(c || '').trim()).filter(Boolean),
                  'r2',
                  want
                );
              }
              const addedNow = m.generated.length - beforeLen;
              if (addedNow > 0) {
                s13ReplenishedGroups += 1;
                s13ReplenishedCount += addedNow;
              }
            }
          } catch (err) {
            if ((err as Error).name === 'AbortError') throw err;
          }
        }

        // Strict copyright & quality discipline: NEVER inject off-topic canned templates in AI mode!
        for (const m of batch) {
          const card = m.eventCard!;
          if (m.generated.length === 0 && cleaningConfig.allowOriginalFallback) {
            m.generated.push({
              id: `${m.id}-orig-0`,
              time: m.centerTime,
              text: m.representativeText.slice(0, 100),
              source: 'original',
              momentId: m.id,
              eventSummary: card.event,
              assertion: card.assertion,
              emotion: card.emotion,
            });
          }

          checkpoint.completedMoments[m.id] = {
            eventCard: m.eventCard,
            generated: m.generated,
            pitfallReasons: m.pitfallReasons,
            rewrittenRounds: m.rewrittenRounds,
          };
        }

        checkpoint.updatedAt = Date.now();
        checkpoint.usage = { ...usage };
        checkpoint.gateStats = { ...gateStats };
        saveCheckpoint(checkpoint);
        completedBatches++;
      };

      const runWorker = async () => {
        while (true) {
          const idx = nextBatchCursor++;
          if (idx >= batches.length) break;
          await processSingleBatch(idx);
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    }

    // ---- 4.4 Density-Gap AI Replenishment Pass (ensures output hits user's targetPerMinute) ----
    const countCurrentGenerated = () =>
      moments.reduce((acc, m) => acc + m.generated.length, 0);

    for (let topUpRound = 1; topUpRound <= 2; topUpRound++) {
      const currentTotal = countCurrentGenerated();
      const deficit = densityCap - currentTotal;
      if (
        deficit <= Math.max(2, Math.floor(densityCap * 0.02)) ||
        usage.budgetTriggered ||
        consecutiveErrors >= 3
      ) {
        break;
      }

      checkAbort();
      reportProgress(
        4,
        '段 4.4 · 目标密度差额 AI 补足',
        Math.min(93, 90 + topUpRound),
        `当前已产出 ${currentTotal}/${densityCap} 条（差 ${deficit} 条达 ${effectiveTargetPerMinute} 条/分），启动第 ${topUpRound} 轮 AI 原创补足…`
      );

      // Prefer unselected high-signal moments first (if any), then expand top-heat selected moments with fresh angles
      const unselectedPool = moments
        .filter((m) => !selectedIdSet.has(m.id) && m.generated.length === 0)
        .sort((a, b) => scoreMoment(b) - scoreMoment(a));

      const useUnselected = unselectedPool.length >= Math.min(6, Math.ceil(deficit / 4));
      const targetBatchCount = Math.min(
        useUnselected ? unselectedPool.length : selectedForAi.length,
        Math.max(4, Math.min(36, Math.ceil((deficit * 1.35) / 5)))
      );

      if (useUnselected && targetBatchCount > 0) {
        const picked = unselectedPool.slice(0, targetBatchCount);
        const perMomentWant = Math.max(3, Math.min(10, Math.ceil((deficit * 1.35) / picked.length)));
        const chunks: ReactionMoment[][] = [];
        for (let i = 0; i < picked.length; i += 6) {
          chunks.push(picked.slice(i, i + 6));
        }

        for (const chunk of chunks) {
          if (countCurrentGenerated() >= densityCap || usage.budgetTriggered || consecutiveErrors >= 3) break;
          checkAbort();
          const payload = JSON.stringify(
            chunk.map((m) => ({
              id: m.id,
              time: formatSeconds(m.centerTime),
              count_needed: Math.min(14, perMomentWant + 2),
              allowed_entities: m.lockedEntities,
              raw_comments: m.sampleTexts.slice(0, 5),
            }))
          );
          try {
            const res = await callWithBackoff(
              [
                { role: 'system', content: INTENT_AND_CREATE_SYSTEM_PROMPT },
                {
                  role: 'user',
                  content: `作品：《${title}》 ${episode}（题材：${genreProfile.label}，单条上限 ${maxLenLimit} 字）\n${showGlossaryHint}${styleDirective}\n请为以下补充观影事件归纳事件卡并原创生成 count_needed 条弹幕（紧扣讨论焦点，严禁空泛套话）：\n${payload}`,
                },
              ],
              aiConfig.temperature,
              6144
            );
            const rows = extractJsonArray<Partial<EventCard> & { id?: string; comments?: unknown[] }>(res.content);
            for (const row of rows) {
              if (!row.id) continue;
              const m = chunk.find((item) => item.id === row.id);
              if (!m) continue;
              selectedIdSet.add(m.id);
              m.tierReason = '密度差额补充 → AI 原创改写';
              const fb = inferRuleEventCard(m.sampleTexts, m.lockedEntities);
              m.eventCard = {
                event:
                  typeof row.event === 'string' && row.event.trim().length >= 4
                    ? row.event.trim().slice(0, 28)
                    : fb.event,
                emotion: VALID_EMOTIONS.includes(row.emotion as EventEmotion)
                  ? (row.emotion as EventEmotion)
                  : fb.emotion,
                emotion_strength: Math.max(
                  1,
                  Math.min(5, Math.round(Number(row.emotion_strength) || fb.emotion_strength))
                ),
                target: VALID_TARGETS.includes(row.target as EventTarget)
                  ? (row.target as EventTarget)
                  : fb.target,
                assertion: VALID_ASSERTIONS.includes(row.assertion as EventAssertion)
                  ? (row.assertion as EventAssertion)
                  : fb.assertion,
                named_entities: m.lockedEntities,
              };
              if (Array.isArray(row.comments)) {
                const beforeLen = m.generated.length;
                runAuditIntoMoment(
                  m,
                  row.comments.map((c) => String(c || '').trim()).filter(Boolean),
                  `topup${topUpRound}`,
                  perMomentWant + 2
                );
                const added = m.generated.length - beforeLen;
                if (added > 0) {
                  s13ReplenishedGroups += 1;
                  s13ReplenishedCount += added;
                }
              }
            }
          } catch (err) {
            if ((err as Error).name === 'AbortError') throw err;
          }
        }
      } else if (selectedForAi.length > 0) {
        // Expand existing selected moments that still have room for distinct viewer angles
        const expandable = [...selectedForAi]
          .filter((m) => m.eventCard)
          .sort(
            (a, b) =>
              (targetCountMap.get(b.id) || 3) - b.generated.length -
                ((targetCountMap.get(a.id) || 3) - a.generated.length) ||
              scoreMoment(b) - scoreMoment(a)
          )
          .slice(0, Math.min(selectedForAi.length, Math.max(4, Math.min(24, Math.ceil((deficit * 1.4) / 4)))));

        const perMomentExtra = Math.max(3, Math.min(8, Math.ceil((deficit * 1.4) / Math.max(1, expandable.length))));
        const chunks: ReactionMoment[][] = [];
        for (let i = 0; i < expandable.length; i += 6) {
          chunks.push(expandable.slice(i, i + 6));
        }

        for (const chunk of chunks) {
          if (countCurrentGenerated() >= densityCap || usage.budgetTriggered || consecutiveErrors >= 3) break;
          checkAbort();
          const payload = JSON.stringify(
            chunk.map((m) => ({
              id: m.id,
              count_needed: Math.min(10, perMomentExtra + 2),
              event_card: m.eventCard,
              allowed_entities: Array.from(
                new Set([...m.lockedEntities, ...(m.eventCard?.named_entities || [])])
              ),
              reference_only_do_not_copy: m.sampleTexts.slice(0, 4),
              already_generated_do_not_repeat: m.generated.slice(0, 6).map((g) => g.text),
            }))
          );
          try {
            const res = await callWithBackoff(
              [
                { role: 'system', content: CREATION_SYSTEM_PROMPT },
                {
                  role: 'user',
                  content: `作品：《${title}》 ${episode}（单条上限 ${maxLenLimit} 字）\n${showGlossaryHint}${styleDirective}\n请为以下事件换全新切入角度补充原创弹幕，严禁与 already_generated_do_not_repeat 或 reference_only_do_not_copy 重复：\n${payload}`,
                },
              ],
              Math.min(0.92, (aiConfig.temperature || 0.75) + 0.08),
              4096
            );
            const rows = extractJsonArray<{ id?: string; comments?: unknown[] }>(res.content);
            for (const row of rows) {
              if (!row.id || !Array.isArray(row.comments)) continue;
              const m = chunk.find((item) => item.id === row.id);
              if (!m) continue;
              const beforeLen = m.generated.length;
              runAuditIntoMoment(
                m,
                row.comments.map((c) => String(c || '').trim()).filter(Boolean),
                `angle${topUpRound}`,
                beforeLen + perMomentExtra + 2
              );
              const added = m.generated.length - beforeLen;
              if (added > 0) {
                s13ReplenishedGroups += 1;
                s13ReplenishedCount += added;
              }
            }
          } catch (err) {
            if ((err as Error).name === 'AbortError') throw err;
          }
        }
      }
    }
  }

  // Clear checkpoint on successful full completion
  clearCleaningCheckpoint(
    title,
    episode,
    items,
    cleaningConfig.genre,
    canUseLlm ? aiConfig.model : 'rules-only'
  );

  // ========================================================
  // Stage 5: Timeline Re-injection, Density Control & IPTV 3-Track Spacing
  // ========================================================
  reportProgress(
    5,
    '段 5 · 时间轴回注与 IPTV 3 轨排布',
    94,
    '正在按目标密度与 IPTV 顶部 3 轨道错峰排布生成 iptv-danmu-raw/v1 成片…'
  );
  checkAbort();

  // Gather all generated comments, prioritizing A > B > C if episode target density cap is hit

  const aComments: CleanedCommentRecord[] = [];
  const bComments: CleanedCommentRecord[] = [];
  const cComments: CleanedCommentRecord[] = [];

  for (const m of moments) {
    // Spread timestamps evenly inside [minTime, maxTime + 2.5] for multi-comment moments
    const span = Math.max(1.2, m.maxTime - m.minTime);
    const n = m.generated.length;
    m.generated.forEach((rec, idx) => {
      const offset = n <= 1 ? 0 : (span / n) * idx + (idx % 2) * 0.25;
      const placedTime = Math.min(
        inferredDuration - 0.5,
        Math.max(0, Number((m.minTime + offset).toFixed(3)))
      );
      const placed: CleanedCommentRecord = { ...rec, time: placedTime };
      if (m.tier === 'A') aComments.push(placed);
      else if (m.tier === 'B') bComments.push(placed);
      else cComments.push(placed);
    });
  }

  let combined: CleanedCommentRecord[] = [...aComments, ...bComments, ...cComments];
  if (combined.length > densityCap) {
    // Keep all A-tier first (or uniformly sample A if even A exceeds cap), then B, then C
    const pickUniform = <T,>(arr: T[], limit: number): T[] => {
      if (limit <= 0) return [];
      if (arr.length <= limit) return arr;
      const out: T[] = [];
      const step = arr.length / limit;
      for (let i = 0; i < limit; i++) {
        out.push(arr[Math.min(arr.length - 1, Math.floor(i * step))]);
      }
      return out;
    };

    const keptA = pickUniform(aComments, densityCap);
    const remAfterA = densityCap - keptA.length;
    const keptB = pickUniform(bComments, remAfterA);
    const remAfterB = remAfterA - keptB.length;
    const keptC = pickUniform(cComments, remAfterB);
    combined = [...keptA, ...keptB, ...keptC];
  }

  combined.sort((a, b) => a.time - b.time);

  const finalComments = cleaningConfig.enforceIptv3TrackSpacing
    ? scheduleIptvThreeTrackTimestamps(combined, inferredDuration)
    : combined;

  const sourceBreakdown = {
    ai: finalComments.filter((c) => c.source === 'ai').length,
    template: finalComments.filter((c) => c.source === 'template').length,
    original: finalComments.filter((c) => c.source === 'original').length,
  };

  const outputItems: ParsedDanmuItem[] = finalComments.map((rec, idx) => ({
    id: `clean-${idx + 1}`,
    time: rec.time,
    mode: 1,
    color: 16777215,
    colorHex: '#FFFFFF',
    uid: '0',
    text: rec.text,
  }));

  const iptvSerialized = serializeToIptvRawV1(
    outputItems,
    {
      title: title || '未命名作品',
      episode: episode || '第1集',
      source: source || (canUseLlm ? `cleaned:${aiConfig.model}` : 'cleaned:rules'),
      animeId,
      episodeId,
      keyword,
      videoDuration: inferredDuration,
    },
    {
      ...iptvConfig,
      maxComments: 0, // Already density-controlled in Stage 5
      normalizePlaceholderFields: true,
    }
  );

  const totalRejectedGates =
    gateStats.gate1Similarity +
    gateStats.gate2Drift +
    gateStats.gate3Assertion +
    gateStats.gate4AiTone +
    gateStats.gate5EntityOrLen;

  const actualPerMinute = Number(
    (outputItems.length / Math.max(1, inferredDuration / 60)).toFixed(1)
  );

  usage.totalTokens = usage.promptTokens + usage.completionTokens + usage.embeddingTokens;

  const stepStats: Cleaning14StepStats = {
    s01Normalized: stage0InputCount,
    s01PreCleanedSymbols,
    s01LikeStripped,
    s01RepeatStripped,
    s01StickerStripped,
    s02NoiseFiltered: stage1NoiseRemoved,
    s02LikeStripped,
    s02PlatformRemoved,
    s02IptvNonCompliantRemoved,
    s02SpamRemoved,
    s03AfterExactDedup,
    s04AfterNearDedup: stage1DedupedCount,
    s05LockedEntityCount: lockedEntities.length,
    s06EncodedCount: unitEmbeddings ? cleanUnits.length : s08TimeMoments,
    s07SemanticGroups,
    s08TimeMoments,
    s09MergedEvents,
    s10IntentEvents: moments.filter((m) => Boolean(m.eventCard)).length,
    s11AiRawGenerated: s11AiRawGenerated || sourceBreakdown.ai + sourceBreakdown.template,
    s12MachinePassed: gateStats.passed,
    s12MachineRejected: totalRejectedGates,
    s13ReplenishedGroups,
    s13ReplenishedCount,
    s14FinalOnScreen: outputItems.length,
  };

  reportProgress(
    5,
    '清洗完成',
    100,
    `已输出 ${outputItems.length} 条符合 iptv-danmu-raw/v1 规范的成片弹幕（总消耗 ${usage.totalTokens.toLocaleString()} Tokens）`
  );

  return {
    runId: `clean-${Date.now()}`,
    createdAt: Date.now(),
    title,
    episode,
    elapsedMs: Date.now() - startedAt,
    episodeDurationSec: inferredDuration,
    actualPerMinute,
    strategyAnalysis,
    stepStats,
    entityStats,
    complianceAuditLogs,
    stage0InputCount,
    stage1NoiseRemoved,
    stage1DedupedCount,
    stage2ClusterCount: clusters.length,
    tierACount: tierAMoments.length,
    tierBCount,
    tierCCount,
    lockedEntities,
    moments,
    finalComments,
    sourceBreakdown,
    gateStats,
    usage,
    outputItems,
    outputIptvJson: iptvSerialized.json,
  };
}

// ============================================================
// Event Mapping Table CSV Exporter (for Content / QA Audit)
// ============================================================

function escapeCsvCell(val: string | number): string {
  const str = String(val ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function exportEventMappingCsv(report: CleaningRunReport): string {
  const header = [
    '时间点(p[1])',
    '时间格式',
    '成片弹幕(m)',
    '来源类型',
    '瞬间ID',
    '事件卡摘要',
    '情绪',
    '断言类型',
  ];
  const rows = report.finalComments.map((rec) => [
    rec.time.toFixed(3),
    formatSeconds(rec.time),
    rec.text,
    rec.source === 'ai' ? 'AI原创' : rec.source === 'template' ? '原创模板池' : '原句保底',
    rec.momentId,
    rec.eventSummary,
    rec.emotion,
    rec.assertion,
  ]);
  return (
    '\uFEFF' +
    [header, ...rows]
      .map((row) => row.map(escapeCsvCell).join(','))
      .join('\r\n')
  );
}
