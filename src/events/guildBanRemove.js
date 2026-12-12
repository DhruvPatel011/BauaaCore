const { EmbedBuilder, AuditLogEvent } = require("discord.js");
const { sendAllLog } = require("../utils/allLogger");
const { hasLogDestination, sendConfiguredLog } = require("../utils/logger");
const { isIgnored } = require("../utils/ignoreManager");

module.exports = {
    name: "guildBanRemove",

    async execute(ban) {
        const guild = ban.guild;

        if (await isIgnored(guild.id, ban.user.id)) {
    console.log(`⏭️ Unban log ignored for $DIL4`);
    return;
}

        const logChannel = await hasLogDestination(guild, "moderation");

        if (!logChannel) return;

        let executor = "Unknown";

        try {
            const auditLogs = await guild.fetchAuditLogs({
                type: AuditLogEvent.MemberBanRemove,
                limit: 5,
            });

            const entry = auditLogs.entries.find(
                entry =>
                    entry.target?.id === ban.user.id &&
                    Date.now() - entry.createdTimestamp < 10000
            );

            if (entry && entry.executor) {
                executor = `${entry.executor} \`${entry.executor.tag}\``;
            }
        } catch (error) {
            console.error("❌ Unban Audit Log Error:", error);
        }

        const unbannedAt = new Intl.DateTimeFormat("en-IN", {
            timeZone: "Asia/Kolkata",
            day: "2-digit",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hour12: true,
        }).format(new Date());

        const embed = new EmbedBuilder()
            .setColor(0x57F287)
            .setTitle("🔓 Member Unbanned")
            .setThumbnail(ban.user.displayAvatarURL({ size: 256 }))
            .setDescription(
                `👤 **User**\n` +
                `${ban.user} \`${ban.user.tag}\`\n\n` +

                `🆔 **User ID**\n` +
                `\`${ban.user.id}\`\n\n` +

                `🛡️ **Unbanned By**\n` +
                `${executor}`
            )
            .setFooter({
                text: `BauaaCore • Unbanned at ${unbannedAt} IST`,
            });

        // Detailed log
        await sendConfiguredLog(guild, "moderation", {
            embeds: [embed],
        });

        // Short log in all-logs
        await sendAllLog({
            guild,
            title: "🔓 Member Unbanned",
            description:
                `👤 **User**\n${ban.user}\n\n` +
                `🛡️ **Unbanned By**\n${executor}`,
            color: 0x57F287,
        });

        console.log(
            `🔓 Member unbanned: ${ban.user.tag} by ${executor}`
        );
    },
};

