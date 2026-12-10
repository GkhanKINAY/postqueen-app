import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import dayjs from 'dayjs';
import {
  BadBody,
  Disconnect,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
//@ts-ignore
import mime from 'mime';
import TelegramBot from 'node-telegram-bot-api';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import striptags from 'striptags';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { toDataURL } from 'qrcode';

const telegramBot = new TelegramBot(process.env.TELEGRAM_TOKEN!);
// Added to support local storage posting
const frontendURL = process.env.FRONTEND_URL || 'http://localhost:5000';
const mediaStorage = process.env.STORAGE_PROVIDER || 'local';

// An entity Telegram's HTML parse mode reads: the four named ones it supports
// and any numeric one.
const TELEGRAM_ENTITY = '(?:amp|lt|gt|quot|#\\d+|#x[\\da-f]+);';

// The composer's HTML reaches the provider with its text still encoded
// (stripHtmlValidation's html path), and Telegram's HTML parse mode reads
// those entities, so they are left alone. Plain text from the API arrives
// as typed, with a bare "<", ">" or "&" that Telegram would refuse ("can't
// parse entities") or lose the text after; those are escaped here.
const telegramEscape = (text: string) =>
  text
    .replace(new RegExp(`&(?!${TELEGRAM_ENTITY})`, 'gi'), '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

// What Telegram receives as the text or caption: HTML parse mode, with
// <strong> as <b>, each paragraph on its own line and a soft line break
// (<br>) as a newline. Only the tags the html path keeps are read as tags
// (and of those only u, strong, p and br are sent); anything else that looks
// like one, a typed "<3" or "<b>", is text.
const telegramText = (message: string) =>
  (message || '')
    .split(/(<\/?(?:p|strong|u|a|ul|li|h[1-3]|br)(?:\s[^<>]*)?>)/)
    .map((part, index) =>
      index % 2
        ? striptags(part, ['u', 'strong', 'p', 'br'])
        : telegramEscape(part)
    )
    .join('')
    .replace(/<strong>/g, '<b>')
    .replace(/<\/strong>/g, '</b>')
    // The editor writes <p dir="auto">, so a paragraph may carry attributes.
    // Paragraphs first: their pattern does not cross the newline a <br>
    // becomes.
    .replace(/<p(?:\s[^>]*)?>(.*?)<\/p>/g, '$1\n')
    .replace(/<br[^>]*>/gi, '\n');

// The length Telegram counts: tags and entities are markup, "&amp;" is one
// character.
const telegramLength = (message: string) =>
  striptags(telegramText(message)).replace(
    new RegExp(`&${TELEGRAM_ENTITY}`, 'gi'),
    '&'
  ).length;

// One file, through the method its type needs. A module function rather than
// a method: /integrations/function can call any provider method by name, and
// this one sends whatever path it is given.
const sendSingleMedia = (
  chatId: string,
  media: {
    type: 'photo' | 'video' | 'document';
    media: string;
    fileOptions: { filename: string; contentType: string };
  },
  options: {
    caption?: string;
    parse_mode?: 'HTML';
    reply_to_message_id?: number;
  }
) =>
  media.type === 'video'
    ? telegramBot.sendVideo(chatId, media.media, options, media.fileOptions)
    : media.type === 'photo'
    ? telegramBot.sendPhoto(chatId, media.media, options, media.fileOptions)
    : telegramBot.sendDocument(
        chatId,
        media.media,
        options,
        media.fileOptions
      );

export class TelegramProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 3; // Telegram has moderate bot API limits
  identifier = 'telegram';
  category = 'chat' as const;
  name = 'Telegram';
  isBetweenSteps = false;
  isWeb3 = true;
  scopes = [] as string[];
  editor = 'html' as const;
  maxLength() {
    return 4096;
  }

  // 4,096 is a text message. Once a message carries a photo, a video or a
  // file, the text goes out as its caption, which Telegram caps at 1,024
  // (sendPhoto, sendVideo, sendDocument and sendMediaGroup alike), counted
  // as displayed: the markup of the HTML parse mode is not counted.
  override async checkValidity(
    posts: Array<ValidityMedia[]>,
    settings: any,
    additionalSettings: any[],
    texts: string[] = []
  ): Promise<string | true> {
    if (
      (posts || []).some(
        (media, index) =>
          (media?.length ?? 0) > 0 && telegramLength(texts[index] || '') > 1024
      )
    ) {
      return 'Telegram captions can be at most 1,024 characters when the message has media';
    }
    return true;
  }

  async refreshToken(refresh_token: string): Promise<AuthTokenDetails> {
    return {
      refreshToken: '',
      expiresIn: 0,
      accessToken: '',
      id: '',
      name: '',
      picture: '',
      username: '',
    };
  }

  // The connect word is made here and kept as the login's code verifier, so
  // only the chat that posted `/connect <word>` can be connected with this
  // state. The connect screen reads the word and the state from the url.
  async generateAuthUrl() {
    const state = makeId(17);
    const word = makeId(10);
    return {
      url: `${word}||${state}`,
      codeVerifier: word,
      state,
    };
  }

  // The chat comes from the pairing getBotId recorded for the login's word;
  // the code the connect screen sends back is not trusted.
  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const pairKey = `telegramPair:${params.codeVerifier}`;
    const pairedChatId = await ioRedis.get(pairKey);
    if (!pairedChatId) {
      return 'No chat found';
    }
    await ioRedis.del(pairKey);

    const chat = await telegramBot.getChat(pairedChatId);

    // The chat's id and kind only: the answer can carry a private chat's
    // invite link and its members' details
    console.log(JSON.stringify({ id: chat?.id, type: chat?.type }));
    if (!chat?.id) {
      return 'No chat found';
    }

    const photo = !chat?.photo?.big_file_id
      ? ''
      : await telegramBot.getFileLink(chat.photo.big_file_id);

    // Modified id to work with chat.username (public groups/channels) or chat.id (private groups/channels) when chat.username is not available
    return {
      id: String(chat.username ? chat.username : chat.id),
      name: chat.title!,
      accessToken: String(chat.id),
      refreshToken: '',
      expiresIn: dayjs().add(200, 'year').unix() - dayjs().unix(),
      picture: photo || '',
      username: chat.username!,
    };
  }

  // Telegram's admin links for the bot, built from its own username, with a
  // QR code of each. Without a bot token there is no bot to link to, so the
  // answer is empty and the connect dialog keeps its earlier steps.
  async getBotLinks() {
    if (!process.env.TELEGRAM_TOKEN) {
      return {};
    }
    const { username } = await telegramBot.getMe();
    const channel = `https://t.me/${username}?startchannel&admin=post_messages+delete_messages`;
    const group = `https://t.me/${username}?startgroup&admin=delete_messages`;
    return {
      username,
      channel: { url: channel, qrCode: await toDataURL(channel) },
      group: { url: group, qrCode: await toDataURL(group) },
    };
  }

  async getBotId(query: { id?: number; word: string }) {
    // Every organization connecting a channel polls this same bot, and
    // `offset` makes Telegram drop every update before it — for all of them.
    // One organization further along could therefore delete another's
    // `/connect` message before that one saw it, and its connection simply
    // never completed. Whoever reads a `/connect` message now records it under
    // the word it carries, and every poll looks there first.
    const key = (word: string) => `telegram:connect:${word}`;
    let found = await ioRedis.get(key(query.word));
    let res: Awaited<ReturnType<typeof telegramBot.getUpdates>> = [];

    if (!found) {
      // Added allowed_updates Ensure only necessary updates are fetched
      res = await telegramBot.getUpdates({
        ...(query.id ? { offset: query.id } : {}),
        allowed_updates: ['message', 'channel_post'],
      });

      for (const update of res) {
        //message.text is for groups, channel_post.text is for channels
        const message = update?.message || update?.channel_post;
        const word = message?.text?.match(/^\/connect (\S+)$/)?.[1];
        if (word && message?.chat?.id) {
          await ioRedis.set(
            key(word),
            JSON.stringify({
              chatId: message.chat.id,
              messageId: message.message_id,
            }),
            'EX',
            15 * 60
          );
        }
      }

      found = await ioRedis.get(key(query.word));
    }

    const match = found
      ? (JSON.parse(found) as { chatId: number; messageId: number })
      : undefined;
    if (match) {
      await ioRedis.del(key(query.word));
    }

    // get correct chatId based on the channel type
    const chatId = match?.chatId;

    // prevents the code from running while chatId is still undefined to avoid the error 'ETELEGRAM: 400 Bad Request: chat_id is empty'. the code would still work eventually but console spam is not pretty
    if (chatId) {
      // The record above is spent on this read, so the chat is paired with
      // the word for authenticate, which connects only a paired chat.
      await ioRedis.set(
        `telegramPair:${query.word}`,
        String(chatId),
        'EX',
        3600
      );
      //get the numberic ID of the bot
      const botId = (await telegramBot.getMe()).id;
      // check if the bot is an admin in the chat
      const isAdmin = await this.botIsAdmin(chatId, botId);
      // get the messageId of the message that triggered the connection
      const connectMessageId = match!.messageId;

      if (!isAdmin) {
        // alternatively you can replace this with a console.log if you do not want to inform the user of the bot's admin status
        telegramBot.sendMessage(
          chatId,
          "Connection Successful. I don't have admin privileges to delete these messages, please go ahead and remove them yourself."
        );
      } else {
        // Delete the message that triggered the connection
        await telegramBot.deleteMessage(chatId, connectMessageId);
        // Send success message to the chat
        const successMessage = await telegramBot.sendMessage(
          chatId,
          'Connection Successful. Message will be deleted in 10 seconds.'
        );
        // Delete the success message after 10 seconds
        setTimeout(async () => {
          await telegramBot.deleteMessage(chatId, successMessage.message_id);
          console.log('Success message deleted.');
        }, 10000);
      }
    }

    // modified lastChatId to work with any type of channel (private/public groups/channels)
    return chatId
      ? { chatId }
      : res.length > 0
      ? {
          lastChatId: res[res.length - 1].update_id + 1,
        }
      : {};
  }

  private processMedia(mediaFiles: PostDetails['media']) {
    return (mediaFiles || []).map((media) => {
      let mediaUrl = media.path;
      if (mediaStorage === 'local' && mediaUrl.startsWith(frontendURL)) {
        mediaUrl = mediaUrl.replace(frontendURL, '');
      }
      // node-telegram-bot-api uploads any local path that exists, so anything
      // that is not a URL has to be a file of the upload directory
      if (!/^https?:\/\//.test(mediaUrl)) {
        mediaUrl = this.localMediaPath(mediaUrl, 'telegram-error');
      }
      //get mime type to pass contentType to telegram api.
      //some photos and videos might not pass telegram api restrictions, so they are sent as documents instead of returning errors
      const mimeType = mime.getType(mediaUrl); // Detect MIME type
      let mediaType: 'photo' | 'video' | 'document';

      if (mimeType?.startsWith('image/')) {
        mediaType = 'photo';
      } else if (mimeType?.startsWith('video/')) {
        mediaType = 'video';
      } else {
        mediaType = 'document';
      }

      return {
        type: mediaType,
        media: mediaUrl,
        fileOptions: {
          filename: media.path.split('/').pop(),
          contentType: mimeType || 'application/octet-stream',
        },
      };
    });
  }

  private async sendMessage(
    accessToken: string,
    message: PostDetails,
    replyToMessageId?: number
  ): Promise<number | null> {
    try {
      return await this.sendMessageInternal(
        accessToken,
        message,
        replyToMessageId
      );
    } catch (error: any) {
      // A refusal from the Bot API is final for this request: anything thrown
      // untyped is published again by the workflow, and Telegram refuses it
      // again. Network failures (EFATAL) and server errors stay untyped.
      const body = error?.response?.body;
      const handleError =
        error?.code === 'ETELEGRAM' && body
          ? this.handleErrors(JSON.stringify(body), body.error_code)
          : undefined;
      if (handleError?.type === 'disconnect') {
        throw new Disconnect(
          'telegram-error',
          JSON.stringify(body),
          Buffer.from(JSON.stringify(body)),
          handleError.value
        );
      }
      if (handleError) {
        throw new BadBody(
          'telegram-error',
          JSON.stringify(body),
          Buffer.from(JSON.stringify(body)),
          handleError.value
        );
      }
      throw error;
    }
  }

  // Classified on the Bot API's documented error_code and parameters
  // (retry_after, migrate_to_chat_id); the description only narrows a case
  // down inside them.
  override handleErrors(
    body: string,
    status: number
  ):
    | { type: 'bad-body' | 'disconnect'; value: string }
    | undefined {
    let parsed: any = {};
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = {};
    }
    const code = parsed.error_code ?? status;
    const description = String(parsed.description || '');

    if (code === 429) {
      const seconds = parsed.parameters?.retry_after;
      return {
        type: 'bad-body',
        value: seconds
          ? `Telegram paused the bot for ${seconds} seconds. Reschedule the post.`
          : 'Telegram paused the bot for a while. Reschedule the post.',
      };
    }

    if (
      /not enough rights|need administrator rights/i.test(description)
    ) {
      return {
        type: 'bad-body',
        value:
          'Give the PostQueen bot permission to post messages and media in this chat.',
      };
    }

    // Only Telegram's own 403 disconnects: a bare HTTP 403 with no Bot API
    // body is not proof the bot was removed.
    if (
      parsed.error_code === 403 ||
      parsed.parameters?.migrate_to_chat_id ||
      (code === 400 && /chat not found/i.test(description))
    ) {
      return {
        type: 'disconnect',
        value:
          'The PostQueen bot can no longer post in this Telegram chat. Add it back as an admin, then reconnect the channel.',
      };
    }

    if (code === 400) {
      const reason = description.replace('Bad Request: ', '');
      return {
        type: 'bad-body',
        value:
          reason === 'failed to get HTTP URL content'
            ? 'Telegram could not download the media. By link it accepts photos up to 5 MB and other files up to 20 MB.'
            : `Telegram rejected the post: ${reason}`,
      };
    }

    return undefined;
  }

  private async sendMessageInternal(
    accessToken: string,
    message: PostDetails,
    replyToMessageId?: number
  ): Promise<number | null> {
    let messageId: number | null = null;
    const mediaFiles = message.media || [];
    const text = telegramText(message.message);

    const processedMedia = this.processMedia(mediaFiles);

    // if there's no media, bot sends a text message only
    if (processedMedia.length === 0) {
      const response = await telegramBot.sendMessage(accessToken, text, {
        parse_mode: 'HTML',
        ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      });
      messageId = response.message_id;
    }
    // if there's only one media, bot sends the media with the text message as caption
    else if (processedMedia.length === 1) {
      const response = await sendSingleMedia(
        accessToken,
        processedMedia[0],
        {
          caption: text,
          parse_mode: 'HTML' as const,
          ...(replyToMessageId
            ? { reply_to_message_id: replyToMessageId }
            : {}),
        }
      );
      messageId = response.message_id;
    }
    // if there are multiple media, bot sends them as a media group - max 10 media per group - with the text as a caption (if there are more than 1 group, the caption will only be sent with the first group)
    else {
      const mediaGroups = this.chunkMedia(processedMedia, 10);
      for (let i = 0; i < mediaGroups.length; i++) {
        // sendMediaGroup takes 2 to 10 items, so a lone leftover (11 files
        // are 10 + 1) goes out on its own, like the groups after the first:
        // no caption, no reply.
        if (mediaGroups[i].length === 1) {
          await sendSingleMedia(accessToken, mediaGroups[i][0], {});
          continue;
        }

        const mediaGroup = mediaGroups[i].map((m, index) => ({
          type: m.type === 'document' ? 'document' : m.type, // Documents are not allowed in media groups
          media: m.media,
          caption: i === 0 && index === 0 ? text : undefined,
          parse_mode: 'HTML',
        }));

        const response = await telegramBot.sendMediaGroup(
          accessToken,
          mediaGroup as any[],
          {
            // Bot API 7.0 replaced `reply_to_message_id` with
            // `reply_parameters`, and node-telegram-bot-api 1.x stopped
            // accepting the old name. Same thread, new spelling.
            ...(replyToMessageId && i === 0
              ? { reply_parameters: { message_id: replyToMessageId } }
              : {}),
          }
        );
        if (i === 0) {
          messageId = response[0].message_id;
        }
      }
    }

    return messageId;
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[]
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;

    const messageId = await this.sendMessage(accessToken, firstPost);

    // for private groups/channels message.id is undefined so the link generated by PostQueen will be unusable "https://t.me/c/undefined/16"
    // to avoid that, we use accessToken instead of message.id and we generate the link manually removing the -100 from the start.
    if (messageId) {
      return [
        {
          id: firstPost.id,
          postId: String(messageId),
          releaseURL: `https://t.me/${
            id !== 'undefined' ? id : `c/${accessToken.replace('-100', '')}`
          }/${messageId}`,
          status: 'completed',
        },
      ];
    }

    return [];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;
    const replyToId = Number(lastCommentId || postId);

    const messageId = await this.sendMessage(accessToken, commentPost, replyToId);

    if (messageId) {
      return [
        {
          id: commentPost.id,
          postId: String(messageId),
          releaseURL: `https://t.me/${
            id !== 'undefined' ? id : `c/${accessToken.replace('-100', '')}`
          }/${messageId}`,
          status: 'completed',
        },
      ];
    }

    return [];
  }
  // chunkMedia is used to split media into groups of "size". 10 is used here because telegram api allows a maximum of 10 media per group
  private chunkMedia(media: { type: string; media: string }[], size: number) {
    const result = [];
    for (let i = 0; i < media.length; i += size) {
      result.push(media.slice(i, i + size));
    }
    return result;
  }

  async botIsAdmin(chatId: number, botId: number): Promise<boolean> {
    try {
      const chatMember = await telegramBot.getChatMember(chatId, botId);

      // `ChatMember` is a union now and only its administrator arm carries
      // `can_delete_messages`. It cannot be narrowed the usual way: the library
      // types `status` as a bare `string` on every arm, so it is not a
      // discriminant. Hence the explicit shape.
      //
      // The owner arm has no such field (the Bot API does not send one), so an
      // owner has to be answered by its status: it has every administrator
      // right, deleting messages included. Only the bot is ever checked here,
      // and a bot cannot own a chat today, so this is for correctness rather
      // than a case that happens.
      const member = chatMember as {
        status: string;
        can_delete_messages?: boolean;
      };

      if (member.status === 'creator') {
        return true;
      }

      if (member.status === 'administrator') {
        return !!member.can_delete_messages;
      }

      return false;
    } catch (error) {
      console.error('Error checking bot privileges:', error);
      return false;
    }
  }
}
