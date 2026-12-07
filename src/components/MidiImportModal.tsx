import React, { useState, useEffect, useMemo } from "react";
import {
  Modal,
  TextInput,
  Select,
  Button,
  Group,
  Stack,
  Badge,
  Text,
  Paper,
  Textarea,
  Box,
  Alert,
  Checkbox,
  SegmentedControl,
} from "@mantine/core";
import { Music, Clock, Gauge, Layers, Play, Save, AlertCircle, Sparkles } from "lucide-react";
import { Difficulty, PianoSheet } from "../lib/types";
import {
  ParsedMidiDocument,
  MidiSimplifyMode,
  convertMidiDocument,
  formatDurationSeconds,
} from "../lib/midi-parser";
import { useTranslation } from "../i18n";

interface MidiImportModalProps {
  opened: boolean;
  onClose: () => void;
  midiDoc: ParsedMidiDocument | null;
  fileName: string;
  onSave: (sheet: Omit<PianoSheet, "id">, playImmediately: boolean) => Promise<void>;
}

export const MidiImportModal: React.FC<MidiImportModalProps> = ({
  opened,
  onClose,
  midiDoc,
  fileName,
  onSave,
}) => {
  const { t } = useTranslation();
  const [title, setTitle] = useState("");
  const [artist, setArtist] = useState("");
  const [difficulty, setDifficulty] = useState<Difficulty>("Normal");
  const [selectedTracks, setSelectedTracks] = useState<number[]>([]);
  const [simplifyMode, setSimplifyMode] = useState<MidiSimplifyMode>("full");
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (opened && midiDoc) {
      const allTracks = midiDoc.tracks.map((tr) => tr.trackIndex);
      setSelectedTracks(allTracks);
      setSimplifyMode("full");
      const initial = convertMidiDocument(midiDoc, fileName, {
        selectedTrackIndices: allTracks,
        simplifyMode: "full",
      });
      setTitle(initial.suggestedTitle);
      setArtist(initial.suggestedArtist);
      setDifficulty(initial.suggestedDifficulty);
      setErrorMsg(null);
    }
  }, [opened, midiDoc, fileName]);

  const midiResult = useMemo(() => {
    if (!midiDoc || selectedTracks.length === 0) return null;
    try {
      return convertMidiDocument(midiDoc, fileName, {
        selectedTrackIndices: selectedTracks,
        simplifyMode,
      });
    } catch {
      return null;
    }
  }, [midiDoc, fileName, selectedTracks, simplifyMode]);

  useEffect(() => {
    if (midiResult) {
      setDifficulty(midiResult.suggestedDifficulty);
    }
  }, [midiResult?.suggestedDifficulty]);

  if (!midiDoc) return null;

  const handleToggleTrack = (trackIndex: number) => {
    setSelectedTracks((prev) => {
      if (prev.includes(trackIndex)) {
        // Keep at least one track selected
        if (prev.length <= 1) return prev;
        return prev.filter((id) => id !== trackIndex);
      }
      return [...prev, trackIndex].sort((a, b) => a - b);
    });
  };

  const handleConfirm = async (playImmediately: boolean) => {
    if (!title.trim()) {
      setErrorMsg(t("uploader.titleRequired"));
      return;
    }
    if (!midiResult) {
      setErrorMsg("Pilih minimal satu track MIDI.");
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      await onSave(
        {
          title: title.trim(),
          artist: artist.trim() || "MIDI Import",
          difficulty,
          bpm: midiResult.bpm,
          content: midiResult.content,
          isPremium: false,
          description: `Diimpor dari MIDI (${fileName}) • ${formatDurationSeconds(midiResult.durationSec)}`,
          tags: ["MIDI Import"],
          midiTimingsMs: midiResult.midiTimingsMs,
          midiHoldMs: midiResult.midiHoldMs,
          midiBaseBpm: midiResult.midiBaseBpm,
        },
        playImmediately
      );
      onClose();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={
        <Group gap="xs">
          <Box
            style={{
              width: 32,
              height: 32,
              borderRadius: "8px",
              backgroundColor: "var(--surface-dark)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--primary)",
            }}
          >
            <Music size={16} />
          </Box>
          <Box>
            <Text fw={700} size="sm" c="var(--ink)">
              {t("midiImport.modalTitle")}
            </Text>
            <Text size="11px" c="dimmed">
              {t("midiImport.modalSubtitle")}
            </Text>
          </Box>
        </Group>
      }
      size="lg"
      centered
      radius="lg"
      styles={{
        content: {
          backgroundColor: "var(--canvas)",
          border: "1px solid var(--hairline)",
        },
        header: {
          backgroundColor: "var(--canvas)",
          borderBottom: "1px solid var(--hairline)",
          paddingBottom: "12px",
        },
      }}
    >
      <Stack gap="md" pt="xs">
        <Group justify="space-between" wrap="wrap" gap="xs">
          <Badge color="teal" variant="light" size="sm" leftSection={<Sparkles size={12} />}>
            {t("midiImport.autoDetectedBadge")}
          </Badge>
          <Text size="11px" c="dimmed" truncate style={{ maxWidth: 300 }}>
            {fileName}
          </Text>
        </Group>

        {/* User only needs to fill Name & Level */}
        <Group grow align="flex-start">
          <TextInput
            label={t("midiImport.titleLabel")}
            placeholder={t("midiImport.titlePlaceholder")}
            value={title}
            onChange={(e) => setTitle(e.currentTarget.value)}
            data-autofocus
            required
          />
          <Select
            label={t("midiImport.levelLabel")}
            description={
              midiResult
                ? t("midiImport.suggestedLevelHint", { level: midiResult.suggestedDifficulty })
                : undefined
            }
            value={difficulty}
            onChange={(val) => setDifficulty((val as Difficulty) || "Normal")}
            data={[
              { value: "Easy", label: "Easy" },
              { value: "Normal", label: "Normal" },
              { value: "Hard", label: "Hard" },
            ]}
          />
        </Group>

        <TextInput
          label={t("midiImport.artistLabel")}
          value={artist}
          onChange={(e) => setArtist(e.currentTarget.value)}
          size="xs"
        />

        {/* Arrangement & Track Filter */}
        <Paper p="sm" radius="md" withBorder style={{ backgroundColor: "var(--surface-card)" }}>
          <Stack gap="xs">
            <Group justify="space-between" align="center" wrap="wrap" gap="xs">
              <Text size="xs" fw={600} c="var(--ink)">
                {t("midiImport.arrangementLabel")}
              </Text>
              <SegmentedControl
                size="xs"
                color="coral"
                value={simplifyMode}
                onChange={(val) => setSimplifyMode((val as MidiSimplifyMode) || "full")}
                data={[
                  { label: t("midiImport.modeFull"), value: "full" },
                  { label: t("midiImport.modeBalanced"), value: "balanced" },
                  { label: t("midiImport.modeMelody"), value: "melody" },
                ]}
              />
            </Group>

            {midiDoc.tracks.length > 1 && (
              <Box>
                <Text size="11px" c="dimmed" mb={6}>
                  {t("midiImport.tracksLabel", { count: midiDoc.tracks.length })}
                </Text>
                <Group gap="sm" wrap="wrap">
                  {midiDoc.tracks.map((tr) => (
                    <Checkbox
                      key={tr.trackIndex}
                      size="xs"
                      color="coral"
                      checked={selectedTracks.includes(tr.trackIndex)}
                      onChange={() => handleToggleTrack(tr.trackIndex)}
                      label={`${tr.name} (${tr.noteCount} nada • ${tr.minNoteName}–${tr.maxNoteName})`}
                    />
                  ))}
                </Group>
              </Box>
            )}
          </Stack>
        </Paper>

        {/* Auto-computed Duration, Rhythm/Speed & Notes */}
        {midiResult && (
          <>
            <Paper p="sm" radius="md" style={{ backgroundColor: "var(--surface-soft)" }} withBorder>
              <Group justify="space-around" wrap="wrap">
                <Group gap={8}>
                  <Clock size={16} color="#e8a55a" />
                  <Box>
                    <Text fw={700} size="sm" c="var(--ink)">
                      {formatDurationSeconds(midiResult.durationSec)}
                    </Text>
                    <Text size="10px" c="dimmed">
                      {t("midiImport.autoDuration")}
                    </Text>
                  </Box>
                </Group>

                <Group gap={8}>
                  <Gauge size={16} color="#cc785c" />
                  <Box>
                    <Text fw={700} size="sm" c="var(--ink)">
                      Asli MuseScore
                    </Text>
                    <Text size="10px" c="dimmed">
                      Irama MIDI Otomatis
                    </Text>
                  </Box>
                </Group>

                <Group gap={8}>
                  <Layers size={16} color="#5db8a6" />
                  <Box>
                    <Text fw={700} size="sm" c="var(--ink)">
                      {midiResult.totalNotes} ({midiResult.chordCount} akord)
                    </Text>
                    <Text size="10px" c="dimmed">
                      {t("midiImport.autoNotes")}
                    </Text>
                  </Box>
                </Group>
              </Group>
            </Paper>

            <Textarea
              label={t("midiImport.sheetPreview")}
              value={midiResult.content}
              readOnly
              minRows={4}
              maxRows={7}
              autosize
              styles={{
                input: {
                  fontFamily: "var(--font-mono)",
                  fontSize: "12px",
                  backgroundColor: "var(--surface-dark)",
                  color: "#faf9f5",
                  borderColor: "rgba(204,120,92,0.3)",
                },
              }}
            />
          </>
        )}

        {errorMsg && (
          <Alert icon={<AlertCircle size={16} />} color="red" variant="light">
            {errorMsg}
          </Alert>
        )}

        <Group justify="flex-end" gap="xs" mt="xs">
          <Button variant="default" onClick={onClose} disabled={saving}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="light"
            color="coral"
            loading={saving}
            disabled={!midiResult}
            leftSection={<Save size={15} />}
            onClick={() => handleConfirm(false)}
          >
            {t("midiImport.saveOnly")}
          </Button>
          <Button
            color="coral"
            loading={saving}
            disabled={!midiResult}
            leftSection={<Play size={15} fill="currentColor" />}
            onClick={() => handleConfirm(true)}
          >
            {t("midiImport.saveAndPlay")}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
};
