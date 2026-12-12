const {
    SlashCommandBuilder,
    PermissionFlagsBits,
    EmbedBuilder,
} = require("discord.js");

const { getAIConfig } = require("../ai/aiConfigManager");

module.exports = {
    data: new SlashCommandBuilder()
        .setName("ai-list-channels")
        .setDescription("Show all configured AI channels.")
        .addIntegerOption(option => option
            .setName("page").setDescription("Page of channels to show.").setMinValue(1))
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

    async execute(interaction) {
        if (!interaction.guild) {
            return interaction.reply({
                content: "This command can only be used inside a server.",
                ephemeral: true,
            });
        }

        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
            return interaction.reply({
                content: "Only administrators can use this command.",
                ephemeral: true,
            });
        }

        await interaction.deferReply({ ephemeral: true });

        try {
            const config = await getAIConfig(interaction.guildId);

            if (!config.channels.length) {
                return interaction.editReply(
                    "No AI channels configured. Use /ai-setup first."
                );
            }

            const pageSize = 50;
            const pageCount = Math.ceil(config.channels.length / pageSize);
            const page = interaction.options.getInteger("page") ?? 1;
            if (page > pageCount) return interaction.editReply(`Choose a page from 1 to ${pageCount}.`);
            const offset = (page - 1) * pageSize;
            const channelNames = config.channels.slice(offset, offset + pageSize).map((channelId, index) => {
                const channel = interaction.guild.channels.cache.get(channelId);
                return `${offset + index + 1}. ${channel ? channel.toString() : `Deleted/Unavailable (${channelId})`}`;
            });

            const embed = new EmbedBuilder()
                .setColor(0x5865F2)
                .setTitle("BauaaCore AI Channels")
                .setDescription(channelNames.join("\n"))
                .addFields({
                    name: "Total Channels",
                    value: String(config.channels.length),
                    inline: true,
                })
                .setFooter({
                    text: pageCount > 1 ? `BauaaCore AI Management · Page ${page} of ${pageCount}` : "BauaaCore AI Management",
                })
                .setTimestamp();

            return interaction.editReply({
                embeds: [embed],
            });

        } catch (error) {
            console.error("[AI List Channels Error]", error);

            return interaction.editReply(
                "Failed to retrieve AI channels."
            );
        }
    },
};
